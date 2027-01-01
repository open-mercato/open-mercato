/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const foreignTenantId = '99999999-9999-4999-8999-999999999999'
const homeOrgId = '22222222-2222-4222-8222-222222222222'
const authorizedOrgId = '33333333-3333-4333-8333-333333333333'
const siblingOrgId = '44444444-4444-4444-8444-444444444444'
const childOrgId = '55555555-5555-4555-8555-555555555555'
const userId = '66666666-6666-4666-8666-666666666666'
const salesOrderId = '77777777-7777-4777-8777-777777777777'
const warehouseId = '88888888-8888-4888-8888-888888888888'
const assignmentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn()
const commandBusExecuteMock = jest.fn()
const userHasAllFeaturesMock = jest.fn()
const loadAssignmentMock = jest.fn()
const runCustomRouteAfterInterceptorsMock = jest.fn()
const resolveTranslationsMock = jest.fn()
const mutationGuard = {
  validateMutation: jest.fn(),
  afterMutationSuccess: jest.fn(),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') return mutationGuard
    if (name === 'commandBus') return { execute: (...args: unknown[]) => commandBusExecuteMock(...args) }
    if (name === 'em') return { fork: jest.fn(() => ({})) }
    if (name === 'rbacService') return { userHasAllFeatures: (...args: unknown[]) => userHasAllFeaturesMock(...args) }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-route-interceptor', () => ({
  runCustomRouteAfterInterceptors: (...args: unknown[]) => runCustomRouteAfterInterceptorsMock(...args),
}))

jest.mock('@open-mercato/core/modules/wms/lib/salesOrderWarehouseAssignment', () => ({
  loadSalesOrderWarehouseAssignmentView: (...args: unknown[]) => loadAssignmentMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: (...args: unknown[]) => resolveTranslationsMock(...args),
}))

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { resolveAuthorizedWmsSalesScope } from '../lib/authorizedOrgScope'
import { DELETE, GET, PATCH, PUT } from '../api/sales-orders/[salesOrderId]/warehouse-assignment/route'
import { POST as assignWarehousePost } from '../api/sales-orders/assign-warehouse/route'
import { POST as unassignWarehousePost } from '../api/sales-orders/unassign-warehouse/route'
import { POST as rerunReservationPost } from '../api/sales-orders/[salesOrderId]/re-run-reservation/route'

const routeContext = { params: { salesOrderId } }

function makeRequest(
  method: string,
  path: string,
  options?: { body?: unknown; cookie?: string },
): Request {
  const headers: Record<string, string> = {}
  if (options?.body !== undefined) headers['content-type'] = 'application/json'
  if (options?.cookie) headers.cookie = options.cookie
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  })
}

beforeAll(async () => {
  await import('../commands/re-run-reservation')
})

beforeEach(() => {
  jest.clearAllMocks()
  resolveTranslationsMock.mockResolvedValue({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })
  getAuthFromRequestMock.mockResolvedValue({
    sub: userId,
    tenantId,
    orgId: homeOrgId,
  })
  resolveOrganizationScopeForRequestMock.mockResolvedValue({
    tenantId,
    selectedId: authorizedOrgId,
    filterIds: [authorizedOrgId],
    allowedIds: [authorizedOrgId],
  })
  isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
  userHasAllFeaturesMock.mockResolvedValue(true)
  loadAssignmentMock.mockResolvedValue(null)
  mutationGuard.validateMutation.mockResolvedValue({
    ok: true,
    shouldRunAfterSuccess: false,
    metadata: null,
  })
  mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
  commandBusExecuteMock.mockResolvedValue({
    result: { assignmentId, warehouseId, status: 'unreserved', unitMismatch: false },
    logEntry: null,
  })
  runCustomRouteAfterInterceptorsMock.mockImplementation(
    async ({ response }: { response: { statusCode: number; body: unknown } }) => ({
      ok: true,
      statusCode: response.statusCode,
      body: response.body,
    }),
  )
})

describe('wms_sales warehouse-assignment GET authorized organization scope', () => {
  const basePath = `/api/wms/sales-orders/${salesOrderId}/warehouse-assignment`

  it('returns 401 when unauthenticated or missing tenant', async () => {
    getAuthFromRequestMock.mockResolvedValueOnce(null)
    const unauthRes = await GET(makeRequest('GET', basePath), routeContext)
    expect(unauthRes.status).toBe(401)
    await expect(unauthRes.json()).resolves.toEqual({ error: 'Unauthorized' })

    getAuthFromRequestMock.mockResolvedValueOnce({ sub: userId, tenantId: null, orgId: homeOrgId })
    const noTenantRes = await GET(makeRequest('GET', basePath), routeContext)
    expect(noTenantRes.status).toBe(401)
    await expect(noTenantRes.json()).resolves.toEqual({ error: 'Unauthorized' })
    expect(loadAssignmentMock).not.toHaveBeenCalled()
  })

  it('localizes 401 unauthorized responses for non-English locales in context and scope helpers', async () => {
    const plTranslations = {
      locale: 'pl',
      dict: { 'wms.errors.unauthorized': 'Brak autoryzacji' },
      t: (key: string) => (key === 'wms.errors.unauthorized' ? 'Brak autoryzacji' : key),
      translate: (key: string, fallback?: string) =>
        key === 'wms.errors.unauthorized' ? 'Brak autoryzacji' : (fallback ?? key),
    }
    resolveTranslationsMock.mockResolvedValue(plTranslations)

    getAuthFromRequestMock.mockResolvedValueOnce(null)
    const unauthRes = await GET(makeRequest('GET', basePath), routeContext)
    expect(unauthRes.status).toBe(401)
    await expect(unauthRes.json()).resolves.toEqual({ error: 'Brak autoryzacji' })

    await expect(
      resolveAuthorizedWmsSalesScope({
        container: container as never,
        auth: null,
        organizationScope: null,
        request: makeRequest('GET', basePath),
      }),
    ).rejects.toMatchObject({ status: 401, body: { error: 'Brak autoryzacji' } })
  })

  it('returns 403 when organization scope is missing, unresolved, or empty', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(null)
    expect((await GET(makeRequest('GET', basePath), routeContext)).status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId: null,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    expect((await GET(makeRequest('GET', basePath), routeContext)).status).toBe(403)

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })
    expect((await GET(makeRequest('GET', basePath), routeContext)).status).toBe(403)
    expect(loadAssignmentMock).not.toHaveBeenCalled()
  })

  it('returns 403 on non-superadmin cross-tenant scope mismatch', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId: foreignTenantId,
      selectedId: authorizedOrgId,
      filterIds: [authorizedOrgId],
      allowedIds: [authorizedOrgId],
    })
    const res = await GET(makeRequest('GET', basePath), routeContext)
    expect(res.status).toBe(403)
    expect(loadAssignmentMock).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid with stale-cookie expiry on GET when selectionRejected', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId,
      selectedId: authorizedOrgId,
      filterIds: [authorizedOrgId],
      allowedIds: [authorizedOrgId],
      selectionRejected: true,
    })
    const res = await GET(
      makeRequest('GET', basePath, { cookie: `om_selected_org=${homeOrgId}` }),
      routeContext,
    )
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(loadAssignmentMock).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie on GET when selectionRejected is caused by feature scope', async () => {
    const scope = {
      tenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: [authorizedOrgId],
      selectionRejected: true,
    }
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(scope)
    isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)

    const res = await GET(
      makeRequest('GET', basePath, { cookie: `om_selected_org=${homeOrgId}` }),
      routeContext,
    )
    expect(res.status).toBe(403)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(loadAssignmentMock).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required under __all__ without query org instead of falling back to home auth.orgId', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [authorizedOrgId],
      allowedIds: [authorizedOrgId],
    })
    const res = await GET(
      makeRequest('GET', basePath, { cookie: 'om_selected_org=__all__' }),
      routeContext,
    )
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(loadAssignmentMock).not.toHaveBeenCalled()
  })

  it('denies unauthorized home auth.orgId query param under __all__ and allows authorized org query param', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [authorizedOrgId],
      allowedIds: [authorizedOrgId],
    })
    const denied = await GET(
      makeRequest('GET', `${basePath}?organizationId=${homeOrgId}`, { cookie: 'om_selected_org=__all__' }),
      routeContext,
    )
    expect(denied.status).toBe(403)
    expect(loadAssignmentMock).not.toHaveBeenCalled()

    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [authorizedOrgId],
      allowedIds: [authorizedOrgId],
    })
    const allowed = await GET(
      makeRequest('GET', `${basePath}?organizationId=${authorizedOrgId}`, { cookie: 'om_selected_org=__all__' }),
      routeContext,
    )
    expect(allowed.status).toBe(200)
    expect(loadAssignmentMock).toHaveBeenCalledWith(expect.anything(), salesOrderId, {
      tenantId,
      organizationId: authorizedOrgId,
    })
  })

  it('denies a sibling org outside selected filterIds even when in allowedIds', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId,
      selectedId: authorizedOrgId,
      filterIds: [authorizedOrgId],
      allowedIds: [authorizedOrgId, siblingOrgId],
    })
    const res = await GET(makeRequest('GET', `${basePath}?organizationId=${siblingOrgId}`), routeContext)
    expect(res.status).toBe(403)
    expect(loadAssignmentMock).not.toHaveBeenCalled()
  })

  it('allows child org inside selected parent filterIds and allowedIds', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId,
      selectedId: authorizedOrgId,
      filterIds: [authorizedOrgId, childOrgId],
      allowedIds: [authorizedOrgId, childOrgId],
    })
    const res = await GET(makeRequest('GET', `${basePath}?organizationId=${childOrgId}`), routeContext)
    expect(res.status).toBe(200)
    expect(loadAssignmentMock).toHaveBeenCalledWith(expect.anything(), salesOrderId, {
      tenantId,
      organizationId: childOrgId,
    })
  })

  it('allows superadmin default home org when no cookie is present, but rejects explicit __all__ and foreign tenant', async () => {
    getAuthFromRequestMock.mockResolvedValue({
      sub: userId,
      tenantId,
      orgId: homeOrgId,
      isSuperAdmin: true,
    })

    // No cookie, same tenant: verifies home org
    resolveOrganizationScopeForRequestMock
      .mockResolvedValueOnce({ tenantId, selectedId: null, filterIds: null, allowedIds: null })
      .mockResolvedValueOnce({ tenantId, selectedId: homeOrgId, filterIds: [homeOrgId], allowedIds: null })
    const noCookieRes = await GET(makeRequest('GET', basePath), routeContext)
    expect(noCookieRes.status).toBe(200)
    expect(loadAssignmentMock).toHaveBeenCalledWith(expect.anything(), salesOrderId, {
      tenantId,
      organizationId: homeOrgId,
    })

    // Explicit __all__ cookie: must fail closed with 400
    loadAssignmentMock.mockClear()
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const allRes = await GET(
      makeRequest('GET', basePath, { cookie: 'om_selected_org=__all__' }),
      routeContext,
    )
    expect(allRes.status).toBe(400)
    await expect(allRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(loadAssignmentMock).not.toHaveBeenCalled()

    // Foreign tenant switch without org cookie: must not leak home org
    getAuthFromRequestMock.mockResolvedValueOnce({
      sub: userId,
      tenantId: foreignTenantId,
      actorTenantId: tenantId,
      orgId: null,
      actorOrgId: homeOrgId,
      isSuperAdmin: true,
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      tenantId: foreignTenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const foreignTenantRes = await GET(makeRequest('GET', basePath), routeContext)
    expect(foreignTenantRes.status).toBe(400)
    await expect(foreignTenantRes.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(loadAssignmentMock).not.toHaveBeenCalled()
  })
})

describe('wms_sales write routes authorized organization scope', () => {
  type WriteRouteCase = {
    name: string
    call: (options?: { body?: Record<string, unknown>; cookie?: string }) => Promise<Response>
    validBody: Record<string, unknown>
    bodyWithoutOrg: Record<string, unknown>
    commandId: string
  }

  const writeRoutes: WriteRouteCase[] = [
    {
      name: 'PUT warehouse-assignment',
      call: (opts) =>
        PUT(
          makeRequest('PUT', `/api/wms/sales-orders/${salesOrderId}/warehouse-assignment`, opts),
          routeContext,
        ),
      validBody: { tenantId, organizationId: authorizedOrgId, warehouseId },
      bodyWithoutOrg: { tenantId, warehouseId },
      commandId: 'wms.sales-order.assign-warehouse',
    },
    {
      name: 'PATCH warehouse-assignment',
      call: (opts) =>
        PATCH(
          makeRequest('PATCH', `/api/wms/sales-orders/${salesOrderId}/warehouse-assignment`, opts),
          routeContext,
        ),
      validBody: { tenantId, organizationId: authorizedOrgId, warehouseId },
      bodyWithoutOrg: { tenantId, warehouseId },
      commandId: 'wms.sales-order.assign-warehouse',
    },
    {
      name: 'DELETE warehouse-assignment',
      call: (opts) =>
        DELETE(
          makeRequest('DELETE', `/api/wms/sales-orders/${salesOrderId}/warehouse-assignment`, opts),
          routeContext,
        ),
      validBody: { organizationId: authorizedOrgId },
      bodyWithoutOrg: {},
      commandId: 'wms.sales-order.unassign-warehouse',
    },
    {
      name: 'POST assign-warehouse',
      call: (opts) =>
        assignWarehousePost(makeRequest('POST', '/api/wms/sales-orders/assign-warehouse', opts)),
      validBody: { salesOrderId, tenantId, organizationId: authorizedOrgId, warehouseId },
      bodyWithoutOrg: { salesOrderId, tenantId, warehouseId },
      commandId: 'wms.sales-order.assign-warehouse',
    },
    {
      name: 'POST unassign-warehouse',
      call: (opts) =>
        unassignWarehousePost(makeRequest('POST', '/api/wms/sales-orders/unassign-warehouse', opts)),
      validBody: { salesOrderId, tenantId, organizationId: authorizedOrgId },
      bodyWithoutOrg: { salesOrderId, tenantId },
      commandId: 'wms.sales-order.unassign-warehouse',
    },
    {
      name: 'POST re-run-reservation',
      call: (opts) =>
        rerunReservationPost(
          makeRequest('POST', `/api/wms/sales-orders/${salesOrderId}/re-run-reservation`, opts),
          routeContext,
        ),
      validBody: { tenantId, organizationId: authorizedOrgId },
      bodyWithoutOrg: { tenantId },
      commandId: 'wms.sales-order.re-run-reservation',
    },
  ]

  describe.each(writeRoutes)('$name', (route) => {
    it('fails closed with 422 organization_selection_invalid without clearing cookie when selectionRejected', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: authorizedOrgId,
        filterIds: [authorizedOrgId],
        allowedIds: [authorizedOrgId],
        selectionRejected: true,
      })

      const res = await route.call({
        body: route.validBody,
        cookie: `om_selected_org=${homeOrgId}`,
      })
      expect(res.status).toBe(422)
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('fails closed with 403 when selectionRejected is caused by feature scope', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [authorizedOrgId],
        selectionRejected: true,
      })
      isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)

      const res = await route.call({
        body: route.validBody,
        cookie: `om_selected_org=${homeOrgId}`,
      })
      expect(res.status).toBe(403)
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('fails closed with 403 on explicitly empty organization scope', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      })

      const res = await route.call({ body: route.validBody })
      expect(res.status).toBe(403)
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('fails closed with 400 organization_scope_required under __all__ when body omits organizationId (never falls back to home auth.orgId)', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: [authorizedOrgId],
        allowedIds: [authorizedOrgId],
      })

      const res = await route.call({
        body: route.bodyWithoutOrg,
        cookie: 'om_selected_org=__all__',
      })
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects unauthorized home org in body with 403 before guards and command bus', async () => {
      const res = await route.call({
        body: { ...route.validBody, organizationId: homeOrgId },
      })
      expect(res.status).toBe(403)
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects with 403 when caller lacks wms.manage_reservations in target org before guards', async () => {
      userHasAllFeaturesMock.mockResolvedValueOnce(false)
      const res = await route.call({ body: route.validBody })
      expect(res.status).toBe(403)
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('executes strictly under authorized org and sets ctx.organizationIds without home org fallback', async () => {
      const res = await route.call({ body: route.validBody })
      expect(res.status).toBe(200)
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        route.commandId,
        expect.objectContaining({
          input: expect.objectContaining({
            tenantId,
            organizationId: authorizedOrgId,
          }),
          ctx: expect.objectContaining({
            selectedOrganizationId: authorizedOrgId,
            organizationIds: [authorizedOrgId],
          }),
        }),
      )
    })
  })

  it('rejects invalid non-UUID organizationId with localized 400 and organizationId issue path on POST custom routes', async () => {
    resolveTranslationsMock.mockResolvedValue({
      locale: 'pl',
      dict: { 'wms.errors.validationFailed': 'Walidacja nie powiodła się' },
      t: (key: string) => (key === 'wms.errors.validationFailed' ? 'Walidacja nie powiodła się' : key),
      translate: (key: string, fallback?: string) =>
        key === 'wms.errors.validationFailed' ? 'Walidacja nie powiodła się' : (fallback ?? key),
    })

    const res1 = await assignWarehousePost(
      makeRequest('POST', '/api/wms/sales-orders/assign-warehouse', {
        body: { salesOrderId, tenantId, warehouseId, organizationId: 'not-a-uuid' },
      }),
    )
    expect(res1.status).toBe(400)
    await expect(res1.json()).resolves.toMatchObject({
      error: 'Walidacja nie powiodła się',
      details: expect.arrayContaining([expect.objectContaining({ path: ['organizationId'] })]),
    })

    const res2 = await unassignWarehousePost(
      makeRequest('POST', '/api/wms/sales-orders/unassign-warehouse', {
        body: { salesOrderId, tenantId, organizationId: 'not-a-uuid' },
      }),
    )
    expect(res2.status).toBe(400)
    await expect(res2.json()).resolves.toMatchObject({
      error: 'Walidacja nie powiodła się',
      details: expect.arrayContaining([expect.objectContaining({ path: ['organizationId'] })]),
    })

    const res3 = await rerunReservationPost(
      makeRequest('POST', `/api/wms/sales-orders/${salesOrderId}/re-run-reservation`, {
        body: { tenantId, organizationId: 'not-a-uuid' },
      }),
      routeContext,
    )
    expect(res3.status).toBe(400)
    await expect(res3.json()).resolves.toMatchObject({
      error: 'Walidacja nie powiodła się',
      details: expect.arrayContaining([expect.objectContaining({ path: ['organizationId'] })]),
    })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })
})

describe('wms.sales-order.re-run-reservation command scope hardening', () => {
  it('fails closed on selectionRejected, empty scope, and unselected org under organizationScope', async () => {
    const handler = commandRegistry.get('wms.sales-order.re-run-reservation')!
    const baseCtx = {
      container,
      auth: { sub: userId, tenantId, orgId: homeOrgId },
      selectedOrganizationId: null,
      organizationIds: null,
      request: makeRequest('POST', `/api/wms/sales-orders/${salesOrderId}/re-run-reservation`),
    }

    await expect(
      handler.execute(
        { salesOrderId, tenantId, organizationId: authorizedOrgId },
        {
          ...baseCtx,
          organizationScope: {
            tenantId,
            selectedId: authorizedOrgId,
            filterIds: [authorizedOrgId],
            allowedIds: [authorizedOrgId],
            selectionRejected: true,
          },
        } as never,
      ),
    ).rejects.toMatchObject({ status: 422, body: { code: 'organization_selection_invalid' } })

    await expect(
      handler.execute(
        { salesOrderId, tenantId, organizationId: authorizedOrgId },
        {
          ...baseCtx,
          organizationScope: {
            tenantId,
            selectedId: null,
            filterIds: [],
            allowedIds: [],
          },
        } as never,
      ),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      handler.execute(
        { salesOrderId, tenantId } as never,
        {
          ...baseCtx,
          organizationScope: {
            tenantId,
            selectedId: null,
            filterIds: [authorizedOrgId],
            allowedIds: [authorizedOrgId],
          },
        } as never,
      ),
    ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
  })

  it('does not fall back to raw auth.orgId in buildLog when organizationScope is present', async () => {
    const handler = commandRegistry.get('wms.sales-order.re-run-reservation')!
    const log = await handler.buildLog!({
      input: { salesOrderId } as never,
      result: { ok: true, status: 'unreserved', unitMismatch: false },
      ctx: {
        container,
        auth: { sub: userId, tenantId, orgId: homeOrgId },
        organizationScope: {
          tenantId,
          selectedId: null,
          filterIds: [authorizedOrgId],
          allowedIds: [authorizedOrgId],
        },
        selectedOrganizationId: null,
        organizationIds: [authorizedOrgId],
      } as never,
    })
    expect(log).toMatchObject({
      tenantId,
      organizationId: null,
    })
  })
})
