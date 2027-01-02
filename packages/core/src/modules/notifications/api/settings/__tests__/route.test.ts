/** @jest-environment node */

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const HOME_ORG = '33333333-3333-4333-8333-333333333333'
const SELECTED_ORG = '44444444-4444-4444-8444-444444444444'
const FORBIDDEN_ORG = '55555555-5555-4555-8555-555555555555'
const USER = '66666666-6666-4666-8666-666666666666'

type MockAuth = {
  sub: string
  tenantId: string | null
  actorTenantId?: string | null
  orgId?: string | null
  isSuperAdmin?: boolean
}

const authState: { auth: MockAuth | null } = {
  auth: { sub: USER, tenantId: TENANT_A, orgId: HOME_ORG },
}

const resolveOrganizationScopeMock = jest.fn<Promise<OrganizationScope>, [unknown]>()
const isSelectionRejectedByFeatureScopeMock = jest.fn<boolean, [OrganizationScope | null | undefined]>()
const requireTenantWideWriteAccessMock = jest.fn<Promise<void>, [unknown]>()
const readSettingsMock = jest.fn()
const saveVersionedSettingsMock = jest.fn()
const resolveDeliveryConfigMock = jest.fn()
const isAllowedAppUrlMock = jest.fn()
const runGuardedNotificationWriteMock = jest.fn(
  async (
    _container: unknown,
    _scope: unknown,
    _req: unknown,
    _options: unknown,
    write: () => Promise<unknown>,
  ) => ({ ok: true, result: await write() }),
)

const container = {
  resolve: jest.fn(),
  dispose: jest.fn(async () => undefined),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authState.auth),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (input: unknown) => resolveOrganizationScopeMock(input),
  isSelectionRejectedByFeatureScope: (scope: OrganizationScope | null | undefined) =>
    isSelectionRejectedByFeatureScopeMock(scope),
}))

jest.mock('@open-mercato/shared/lib/auth/tenantWideWriteAccess', () => ({
  requireTenantWideWriteAccess: (input: unknown) => requireTenantWideWriteAccessMock(input),
}))

jest.mock('../../../lib/deliverySettings', () => ({
  readNotificationDeliverySettings: (...args: unknown[]) => readSettingsMock(...args),
  saveVersionedNotificationDeliverySettings: (...args: unknown[]) => saveVersionedSettingsMock(...args),
}))

jest.mock('../../../lib/deliveryConfig', () => ({
  resolveNotificationDeliveryConfig: (...args: unknown[]) => resolveDeliveryConfigMock(...args),
  isAllowedNotificationAppUrl: (...args: unknown[]) => isAllowedAppUrlMock(...args),
}))

jest.mock('../../../lib/routeHelpers', () => {
  const actual = jest.requireActual('../../../lib/routeHelpers')
  return {
    ...actual,
    runGuardedNotificationWrite: (...args: never[]) => runGuardedNotificationWriteMock(...args),
  }
})

import { GET, POST } from '../route'

function getRequest(cookie?: string): Request {
  const headers = new Headers()
  if (cookie) headers.set('cookie', cookie)
  return new Request('https://example.test/api/notifications/settings', { method: 'GET', headers })
}

function postRequest(body: unknown, cookie?: string): Request {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (cookie) headers.set('cookie', cookie)
  return new Request('https://example.test/api/notifications/settings', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

const sampleSettings = {
  settings: {
    panelPath: '/backend/notifications',
    strategies: { database: { enabled: true }, email: { enabled: true } },
  },
  updatedAt: '2026-12-31T00:00:00.000Z',
}

beforeEach(() => {
  jest.clearAllMocks()
  authState.auth = { sub: USER, tenantId: TENANT_A, orgId: HOME_ORG }
  resolveOrganizationScopeMock.mockResolvedValue({
    selectedId: SELECTED_ORG,
    filterIds: [SELECTED_ORG],
    allowedIds: [SELECTED_ORG],
    tenantId: TENANT_A,
  })
  isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
  requireTenantWideWriteAccessMock.mockResolvedValue(undefined)
  readSettingsMock.mockResolvedValue(sampleSettings)
  saveVersionedSettingsMock.mockResolvedValue(sampleSettings)
  resolveDeliveryConfigMock.mockResolvedValue(sampleSettings.settings)
  isAllowedAppUrlMock.mockReturnValue(true)
  runGuardedNotificationWriteMock.mockImplementation(
    async (_c: unknown, _s: unknown, _r: unknown, _o: unknown, write: () => Promise<unknown>) => ({
      ok: true,
      result: await write(),
    }),
  )
})

describe('GET /api/notifications/settings authorized organization scope', () => {
  it('returns 401 when unauthenticated or auth.sub is whitespace-only', async () => {
    authState.auth = null
    expect((await GET(getRequest())).status).toBe(401)
    authState.auth = { sub: '   ', tenantId: TENANT_A, orgId: HOME_ORG }
    expect((await GET(getRequest())).status).toBe(401)
    expect(resolveOrganizationScopeMock).not.toHaveBeenCalled()
  })

  it('falls back to actorTenantId when auth.tenantId is null', async () => {
    authState.auth = { sub: USER, tenantId: null, actorTenantId: TENANT_A, orgId: HOME_ORG }
    const response = await GET(getRequest())
    expect(response.status).toBe(200)
    expect(resolveOrganizationScopeMock).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_A }))
    expect(readSettingsMock).toHaveBeenCalledWith(container, TENANT_A)
  })

  it('returns 403 tenant_scope_required when tenant is missing', async () => {
    authState.auth = { sub: USER, tenantId: null, orgId: HOME_ORG }
    const response = await GET(getRequest())
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ code: 'tenant_scope_required' })
    expect(resolveOrganizationScopeMock).not.toHaveBeenCalled()
  })

  it('reads settings when authorized organization scope resolves cleanly', async () => {
    const req = getRequest(`om_selected_org=${SELECTED_ORG}`)
    const response = await GET(req)
    expect(response.status).toBe(200)
    expect(resolveOrganizationScopeMock).toHaveBeenCalledWith({
      container,
      auth: authState.auth,
      request: req,
      tenantId: TENANT_A,
    })
    expect(readSettingsMock).toHaveBeenCalledWith(container, TENANT_A)
    await expect(response.json()).resolves.toEqual(sampleSettings)
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 422 organization_selection_invalid and clears stale cookie on rejected selection', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [SELECTED_ORG],
      tenantId: TENANT_A,
      selectionRejected: true,
    })

    const response = await GET(getRequest(`om_selected_org=${FORBIDDEN_ORG}`))
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBe('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(readSettingsMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 without clearing cookie when selection was rejected by feature scope', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [SELECTED_ORG],
      tenantId: TENANT_A,
      selectionRejected: true,
    })
    isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)

    const response = await GET(getRequest(`om_selected_org=${HOME_ORG}`))
    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(readSettingsMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 on explicitly empty allowedIds or filterIds', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_A,
    })

    const emptyAllowedResponse = await GET(getRequest())
    expect(emptyAllowedResponse.status).toBe(403)
    expect(readSettingsMock).not.toHaveBeenCalled()

    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: null,
      tenantId: TENANT_A,
    })

    const emptyFilterResponse = await GET(getRequest())
    expect(emptyFilterResponse.status).toBe(403)
    expect(readSettingsMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 without clearing cookie when allowedIds is empty even if selectionRejected is true', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_A,
      selectionRejected: true,
    })

    const response = await GET(getRequest(`om_selected_org=${FORBIDDEN_ORG}`))
    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(readSettingsMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 when derived selectedId is outside allowedIds or filterIds', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: FORBIDDEN_ORG,
      filterIds: [SELECTED_ORG],
      allowedIds: [SELECTED_ORG],
      tenantId: TENANT_A,
    })

    const response = await GET(getRequest())
    expect(response.status).toBe(403)
    expect(readSettingsMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 when resolved organizationScope tenant does not match requested tenant', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_B,
    })

    const response = await GET(getRequest())
    expect(response.status).toBe(403)
    expect(readSettingsMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })
})

describe('POST /api/notifications/settings authorized organization scope', () => {
  const validBody = { panelPath: '/backend/notifications' }

  it('stamps authorized selected organization (never raw auth.orgId) into runGuardedNotificationWrite', async () => {
    const req = postRequest(validBody, `om_selected_org=${SELECTED_ORG}`)
    const response = await POST(req)

    expect(response.status).toBe(200)
    expect(resolveOrganizationScopeMock).toHaveBeenCalledWith({
      container,
      auth: authState.auth,
      request: req,
      tenantId: TENANT_A,
    })
    expect(requireTenantWideWriteAccessMock).toHaveBeenCalledWith({
      container,
      userId: USER,
      tenantId: TENANT_A,
      features: ['notifications.manage'],
    })
    expect(runGuardedNotificationWriteMock).toHaveBeenCalledTimes(1)
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; organizationIds?: string[] | null; userId: string },
    ]
    expect(guardScope).toEqual({
      tenantId: TENANT_A,
      organizationId: SELECTED_ORG,
      organizationIds: [SELECTED_ORG],
      userId: USER,
    })
    expect(guardScope.organizationId).not.toBe(HOME_ORG)
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('passes null organizationId under an unrestricted all-organizations scope (never falling back to auth.orgId)', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_A,
    })

    const response = await POST(postRequest(validBody, 'om_selected_org=__all__'))
    expect(response.status).toBe(200)
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; organizationIds?: string[] | null; userId: string },
    ]
    expect(guardScope).toEqual({
      tenantId: TENANT_A,
      organizationId: null,
      organizationIds: null,
      userId: USER,
    })
  })

  it('derives the sole authorized organization when no org cookie is set and allowedIds has one org', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [SELECTED_ORG],
      allowedIds: [SELECTED_ORG],
      tenantId: TENANT_A,
    })

    const response = await POST(postRequest(validBody))
    expect(response.status).toBe(200)
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { organizationId: string | null },
    ]
    expect(guardScope.organizationId).toBe(SELECTED_ORG)
  })

  it('fails closed with 422 without clearing cookie on rejected organization selection before tenant-wide check or write', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [SELECTED_ORG],
      tenantId: TENANT_A,
      selectionRejected: true,
    })

    const response = await POST(postRequest(validBody, `om_selected_org=${FORBIDDEN_ORG}`))
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBeNull()
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(requireTenantWideWriteAccessMock).not.toHaveBeenCalled()
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(saveVersionedSettingsMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 on explicitly empty organization scope before tenant-wide check or write', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_A,
    })

    const response = await POST(postRequest(validBody))
    expect(response.status).toBe(403)
    expect(requireTenantWideWriteAccessMock).not.toHaveBeenCalled()
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(saveVersionedSettingsMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('keeps organizationId null (never HOME_ORG or filterIds[0]) for multi-org scope without a single selectedId', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [SELECTED_ORG, HOME_ORG],
      allowedIds: [SELECTED_ORG, HOME_ORG],
      tenantId: TENANT_A,
    })

    const response = await POST(postRequest(validBody))
    expect(response.status).toBe(200)
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; organizationIds?: string[] | null; userId: string },
    ]
    expect(guardScope).toEqual({
      tenantId: TENANT_A,
      organizationId: null,
      organizationIds: [SELECTED_ORG, HOME_ORG],
      userId: USER,
    })
  })

  it('fails closed with 403 without clearing cookie on POST feature-scope rejection', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [SELECTED_ORG],
      tenantId: TENANT_A,
      selectionRejected: true,
    })
    isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)

    const response = await POST(postRequest(validBody, `om_selected_org=${HOME_ORG}`))
    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(requireTenantWideWriteAccessMock).not.toHaveBeenCalled()
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(saveVersionedSettingsMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on POST when organizationScope tenant does not match requested tenant', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_B,
    })

    const response = await POST(postRequest(validBody))
    expect(response.status).toBe(403)
    expect(requireTenantWideWriteAccessMock).not.toHaveBeenCalled()
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(saveVersionedSettingsMock).not.toHaveBeenCalled()
  })

  it('fails closed with 422 before parsing malformed JSON when organization selection is rejected', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [SELECTED_ORG],
      tenantId: TENANT_A,
      selectionRejected: true,
    })
    const malformedReq = new Request('https://example.test/api/notifications/settings', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `om_selected_org=${FORBIDDEN_ORG}`,
      },
      body: '{not-valid-json',
    })

    const response = await POST(malformedReq)
    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(requireTenantWideWriteAccessMock).not.toHaveBeenCalled()
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
  })

  it('rejects org-restricted writers via requireTenantWideWriteAccess and preserves CrudHttpError headers', async () => {
    requireTenantWideWriteAccessMock.mockRejectedValueOnce(
      new CrudHttpError(
        403,
        { error: 'Changing this tenant-wide setting requires access to all organizations.' },
        { headers: { 'x-test-guard': 'preserved' } },
      ),
    )

    const response = await POST(postRequest(validBody, `om_selected_org=${SELECTED_ORG}`))
    expect(response.status).toBe(403)
    expect(response.headers.get('x-test-guard')).toBe('preserved')
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(saveVersionedSettingsMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })
})
