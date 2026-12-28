/** @jest-environment node */

import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'

const TENANT = '11111111-1111-4111-8111-111111111111'
const HOME_ORG = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'

const authState: { auth: { sub: string; tenantId: string; orgId?: string | null; isSuperAdmin?: boolean } | null } = {
  auth: { sub: USER, tenantId: TENANT, orgId: HOME_ORG },
}

const listForUserMock = jest.fn()
const setPreferencesMock = jest.fn()
const resolveAuthorizedOrgMock = jest.fn()
const emitNotificationEventMock = jest.fn()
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
  dispose: jest.fn(async () => {}),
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
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => resolveAuthorizedOrgMock(...args),
}))

jest.mock('../../../lib/notificationPreferenceService', () => ({
  resolveNotificationPreferenceService: () => ({
    listForUser: (...args: unknown[]) => listForUserMock(...args),
    setPreferences: (...args: unknown[]) => setPreferencesMock(...args),
  }),
}))

jest.mock('../../../events', () => ({
  PREFERENCE_UPDATED_EVENT: 'notifications.preference.updated',
  emitNotificationEvent: (...args: unknown[]) => emitNotificationEventMock(...args),
}))

jest.mock('../../../lib/routeHelpers', () => {
  const actual = jest.requireActual('../../../lib/routeHelpers')
  return {
    ...actual,
    runGuardedNotificationWrite: (...args: never[]) => runGuardedNotificationWriteMock(...args),
  }
})

import { GET, PUT } from '../route'

function getRequest(cookie?: string): Request {
  const headers = new Headers()
  if (cookie) headers.set('cookie', cookie)
  return new Request('https://example.test/api/notifications/preferences', { method: 'GET', headers })
}

function putRequest(body: unknown, cookie?: string): Request {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (cookie) headers.set('cookie', cookie)
  return new Request('https://example.test/api/notifications/preferences', {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  })
}

const validPayload = {
  preferences: [{ notificationTypeId: 'sales.order.created', channel: 'email', enabled: false }],
}

beforeEach(() => {
  jest.clearAllMocks()
  authState.auth = { sub: USER, tenantId: TENANT, orgId: HOME_ORG }
  resolveAuthorizedOrgMock.mockResolvedValue(SELECTED_ORG)
  listForUserMock.mockResolvedValue([
    { notificationTypeId: 'sales.order.created', channel: 'email', enabled: false },
  ])
  setPreferencesMock.mockResolvedValue(1)
  runGuardedNotificationWriteMock.mockImplementation(
    async (_c: unknown, _s: unknown, _r: unknown, _o: unknown, write: () => Promise<unknown>) => ({
      ok: true,
      result: await write(),
    }),
  )
})

describe('GET /api/notifications/preferences', () => {
  it('401s without an authenticated tenant', async () => {
    authState.auth = null
    const response = await GET(getRequest())
    expect(response.status).toBe(401)
    expect(resolveAuthorizedOrgMock).not.toHaveBeenCalled()
  })

  it('resolves the authorized selected organization before listing preferences', async () => {
    const req = getRequest(`om_selected_org=${SELECTED_ORG}`)
    const response = await GET(req)
    expect(response.status).toBe(200)
    expect(resolveAuthorizedOrgMock).toHaveBeenCalledWith({
      container,
      auth: authState.auth,
      request: req,
      allowAllOrganizations: true,
    })
    expect(listForUserMock).toHaveBeenCalledWith({ tenantId: TENANT, userId: USER })
    const body = (await response.json()) as { items: unknown[] }
    expect(body.items).toEqual([{ notificationTypeId: 'sales.order.created', channel: 'email', enabled: false }])
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 when the caller has an explicitly empty organization scope', async () => {
    resolveAuthorizedOrgMock.mockRejectedValueOnce(forbidden())
    const response = await GET(getRequest())
    expect(response.status).toBe(403)
    expect(listForUserMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 422 and preserves the stale-cookie clearance header on invalid org selection', async () => {
    const clearCookie = 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax'
    resolveAuthorizedOrgMock.mockRejectedValueOnce(
      new CrudHttpError(
        422,
        { error: 'Selected organization unavailable', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': clearCookie } },
      ),
    )
    const response = await GET(getRequest('om_selected_org=dead-org'))
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBe(clearCookie)
    expect(listForUserMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })
})

describe('PUT /api/notifications/preferences', () => {
  it('401s without an authenticated tenant', async () => {
    authState.auth = null
    const response = await PUT(putRequest(validPayload))
    expect(response.status).toBe(401)
    expect(resolveAuthorizedOrgMock).not.toHaveBeenCalled()
  })

  it('uses the authorized selected organization (not raw auth.orgId) for mutation guard and event emission', async () => {
    const req = putRequest(validPayload, `om_selected_org=${SELECTED_ORG}`)
    const response = await PUT(req)
    expect(response.status).toBe(200)
    expect(resolveAuthorizedOrgMock).toHaveBeenCalledWith({
      container,
      auth: authState.auth,
      request: req,
      allowAllOrganizations: true,
    })
    expect(runGuardedNotificationWriteMock).toHaveBeenCalledTimes(1)
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; userId: string },
    ]
    expect(guardScope).toEqual({
      tenantId: TENANT,
      organizationId: SELECTED_ORG,
      userId: USER,
    })
    expect(guardScope.organizationId).not.toBe(HOME_ORG)
    expect(emitNotificationEventMock).toHaveBeenCalledWith(
      'notifications.preference.updated',
      {
        tenantId: TENANT,
        organizationId: SELECTED_ORG,
        userId: USER,
      },
      { tenantId: TENANT, organizationId: SELECTED_ORG },
    )
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('preserves null organizationId when an unrestricted caller selects all organizations', async () => {
    resolveAuthorizedOrgMock.mockResolvedValueOnce(null)
    const response = await PUT(putRequest(validPayload, 'om_selected_org=__all__'))
    expect(response.status).toBe(200)
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; userId: string },
    ]
    expect(guardScope.organizationId).toBeNull()
    expect(emitNotificationEventMock).toHaveBeenCalledWith(
      'notifications.preference.updated',
      { tenantId: TENANT, organizationId: null, userId: USER },
      { tenantId: null, organizationId: null },
    )
  })

  it('fails closed with 403 on empty organization scope without running guards, writing, or emitting events', async () => {
    resolveAuthorizedOrgMock.mockRejectedValueOnce(forbidden())
    const response = await PUT(putRequest(validPayload))
    expect(response.status).toBe(403)
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(setPreferencesMock).not.toHaveBeenCalled()
    expect(emitNotificationEventMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 422 on rejected organization selection without running guards, writing, or emitting events', async () => {
    resolveAuthorizedOrgMock.mockRejectedValueOnce(
      new CrudHttpError(422, { error: 'Selected organization unavailable', code: 'organization_selection_invalid' }),
    )
    const response = await PUT(putRequest(validPayload, 'om_selected_org=dead-org'))
    expect(response.status).toBe(422)
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(setPreferencesMock).not.toHaveBeenCalled()
    expect(emitNotificationEventMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })
})
