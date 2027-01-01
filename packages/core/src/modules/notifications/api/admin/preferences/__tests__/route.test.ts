/** @jest-environment node */

import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const HOME_ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ORG_C = '44444444-4444-4444-8444-444444444444'
const ACTOR_USER = '55555555-5555-4555-8555-555555555555'
const TARGET_USER = '66666666-6666-4666-8666-666666666666'

const authState: {
  auth: { sub: string; tenantId: string | null; orgId?: string | null; isSuperAdmin?: boolean } | null
} = {
  auth: { sub: ACTOR_USER, tenantId: TENANT, orgId: HOME_ORG_A },
}

const findOneWithDecryptionMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn<Promise<OrganizationScope>, [unknown]>()
const isSelectionRejectedByFeatureScopeMock = jest.fn<boolean, [OrganizationScope | null | undefined]>()
const assertActorCanAccessUserTargetMock = jest.fn()
const listForUserMock = jest.fn()
const setPreferencesMock = jest.fn()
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

const em = { __tag: 'em' }
const rbacService = { __tag: 'rbacService' }
const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'rbacService') return rbacService
    throw new Error(`Unexpected resolve: ${name}`)
  }),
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

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (input: unknown) => resolveOrganizationScopeForRequestMock(input),
  isSelectionRejectedByFeatureScope: (scope: OrganizationScope | null | undefined) =>
    isSelectionRejectedByFeatureScopeMock(scope),
}))

jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  assertActorCanAccessUserTarget: (...args: unknown[]) => assertActorCanAccessUserTargetMock(...args),
}))

jest.mock('../../../../lib/notificationPreferenceService', () => ({
  resolveNotificationPreferenceService: () => ({
    listForUser: (...args: unknown[]) => listForUserMock(...args),
    setPreferences: (...args: unknown[]) => setPreferencesMock(...args),
  }),
}))

jest.mock('../../../../events', () => ({
  PREFERENCE_UPDATED_EVENT: 'notifications.preference.updated',
  emitNotificationEvent: (...args: unknown[]) => emitNotificationEventMock(...args),
}))

jest.mock('../../../../lib/routeHelpers', () => {
  const actual = jest.requireActual('../../../../lib/routeHelpers')
  return {
    ...actual,
    runGuardedNotificationWrite: (...args: never[]) => runGuardedNotificationWriteMock(...args),
  }
})

import { GET, PUT } from '../route'

function getRequest(userId: string | null = TARGET_USER, cookie?: string): Request {
  const headers = new Headers()
  if (cookie) headers.set('cookie', cookie)
  const qs = userId === null ? '' : `?userId=${encodeURIComponent(userId)}`
  return new Request(`https://example.test/api/notifications/admin/preferences${qs}`, {
    method: 'GET',
    headers,
  })
}

function putRequest(body: unknown, cookie?: string): Request {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (cookie) headers.set('cookie', cookie)
  return new Request('https://example.test/api/notifications/admin/preferences', {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  })
}

const validPayload = {
  userId: TARGET_USER,
  preferences: [{ notificationTypeId: 'sales.order.created', channel: 'email', enabled: false }],
}

beforeEach(() => {
  jest.clearAllMocks()
  authState.auth = { sub: ACTOR_USER, tenantId: TENANT, orgId: HOME_ORG_A }
  resolveOrganizationScopeForRequestMock.mockResolvedValue({
    selectedId: ORG_B,
    filterIds: [ORG_B],
    allowedIds: [ORG_B],
    tenantId: TENANT,
  })
  isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
  findOneWithDecryptionMock.mockResolvedValue({
    id: TARGET_USER,
    tenantId: TENANT,
    organizationId: ORG_B,
  })
  assertActorCanAccessUserTargetMock.mockResolvedValue(undefined)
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

describe('GET /api/notifications/admin/preferences', () => {
  it('returns 401 when unauthenticated or missing tenantId', async () => {
    authState.auth = null
    expect((await GET(getRequest())).status).toBe(401)

    authState.auth = { sub: ACTOR_USER, tenantId: '   ', orgId: HOME_ORG_A }
    expect((await GET(getRequest())).status).toBe(401)
    expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
  })

  it('returns 400 when userId query parameter is invalid', async () => {
    const response = await GET(getRequest('not-a-uuid'))
    expect(response.status).toBe(400)
    expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
  })

  it('uses resolved authorized org scope (not raw auth.orgId) for restricted-org admin targeting Org B', async () => {
    const req = getRequest(TARGET_USER, `om_selected_org=${ORG_B}`)
    const response = await GET(req)

    expect(response.status).toBe(200)
    expect(assertActorCanAccessUserTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        em,
        rbacService,
        actorUserId: ACTOR_USER,
        tenantId: TENANT,
        organizationId: ORG_B,
        targetUserId: TARGET_USER,
        organizationScope: {
          selectedId: ORG_B,
          filterIds: [ORG_B],
          allowedIds: [ORG_B],
          tenantId: TENANT,
        },
      }),
    )
    expect(listForUserMock).toHaveBeenCalledWith({ tenantId: TENANT, userId: TARGET_USER })
    const body = (await response.json()) as { items: unknown[] }
    expect(body.items).toEqual([{ notificationTypeId: 'sales.order.created', channel: 'email', enabled: false }])
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('derives authorized org scope (not home auth.orgId) when restricted admin sends no org cookie', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT,
    })

    const response = await GET(getRequest(TARGET_USER))
    expect(response.status).toBe(200)
    expect(assertActorCanAccessUserTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_B,
      }),
    )
  })

  it('fails closed with 403 before user lookup when allowedIds is explicitly empty', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT,
    })

    const response = await GET(getRequest(TARGET_USER))
    expect(response.status).toBe(403)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(assertActorCanAccessUserTargetMock).not.toHaveBeenCalled()
    expect(listForUserMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 (not 422) when allowedIds is empty even if selectionRejected is true', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT,
      selectionRejected: true,
    })

    const response = await GET(getRequest(TARGET_USER, `om_selected_org=${ORG_C}`))
    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 before user lookup when filterIds is explicitly empty', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT,
    })

    const response = await GET(getRequest(TARGET_USER))
    expect(response.status).toBe(403)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(listForUserMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 before user lookup when resolved scope tenant mismatches auth tenant', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: OTHER_TENANT,
    })

    const response = await GET(getRequest(TARGET_USER))
    expect(response.status).toBe(403)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('fails closed with 422 and clears om_selected_org cookie on GET when selectionRejected is true', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT,
      selectionRejected: true,
    })

    const response = await GET(getRequest(TARGET_USER, `om_selected_org=${ORG_C}`))
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBe('om_selected_org=; Path=/; Max-Age=0; SameSite=Lax')
    const body = (await response.json()) as { code?: string }
    expect(body.code).toBe('organization_selection_invalid')
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(listForUserMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 without clearing om_selected_org cookie when rejected solely by feature scope', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT,
      selectionRejected: true,
    })
    isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)

    const response = await GET(getRequest(TARGET_USER, `om_selected_org=${HOME_ORG_A}`))
    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(listForUserMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 when selectedId is outside allowedIds', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: HOME_ORG_A,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT,
    })

    const response = await GET(getRequest(TARGET_USER))
    expect(response.status).toBe(403)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('returns 404 when target user does not exist in tenant', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(null)

    const response = await GET(getRequest(TARGET_USER))
    expect(response.status).toBe(404)
    expect(assertActorCanAccessUserTargetMock).not.toHaveBeenCalled()
    expect(listForUserMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('returns 403 when assertActorCanAccessUserTarget rejects an out-of-org target user', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: TARGET_USER,
      tenantId: TENANT,
      organizationId: HOME_ORG_A,
    })
    assertActorCanAccessUserTargetMock.mockRejectedValueOnce(forbidden('Not authorized to access this user.'))

    const response = await GET(getRequest(TARGET_USER, `om_selected_org=${ORG_B}`))
    expect(response.status).toBe(403)
    expect(listForUserMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('allows superadmin with all-organizations scope (null org ids)', async () => {
    authState.auth = { sub: ACTOR_USER, tenantId: TENANT, orgId: null, isSuperAdmin: true }
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT,
    })

    const response = await GET(getRequest(TARGET_USER, 'om_selected_org=__all__'))
    expect(response.status).toBe(200)
    expect(assertActorCanAccessUserTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: null,
        organizationScope: {
          selectedId: null,
          filterIds: null,
          allowedIds: null,
          tenantId: TENANT,
        },
      }),
    )
  })
})

describe('PUT /api/notifications/admin/preferences', () => {
  it('returns 401 when unauthenticated', async () => {
    authState.auth = null
    const response = await PUT(putRequest(validPayload))
    expect(response.status).toBe(401)
    expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
  })

  it('returns 400 on invalid payload', async () => {
    const response = await PUT(putRequest({ userId: 'bad', preferences: [] }))
    expect(response.status).toBe(400)
    expect(resolveOrganizationScopeForRequestMock).not.toHaveBeenCalled()
  })

  it('uses authorized/target org (not raw home auth.orgId) for grant check, mutation guard, and event emission', async () => {
    const req = putRequest(validPayload, `om_selected_org=${ORG_B}`)
    const response = await PUT(req)

    expect(response.status).toBe(200)
    expect(assertActorCanAccessUserTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG_B,
      }),
    )
    expect(runGuardedNotificationWriteMock).toHaveBeenCalledTimes(1)
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; organizationIds: string[] | null; userId: string },
    ]
    expect(guardScope).toEqual({
      tenantId: TENANT,
      organizationId: ORG_B,
      organizationIds: [ORG_B],
      userId: ACTOR_USER,
    })
    expect(guardScope.organizationId).not.toBe(HOME_ORG_A)
    expect(emitNotificationEventMock).toHaveBeenCalledWith(
      'notifications.preference.updated',
      {
        tenantId: TENANT,
        organizationId: ORG_B,
        userId: TARGET_USER,
      },
      { tenantId: TENANT, organizationId: ORG_B },
    )
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('scopes mutation guard and event to target user organization for multi-org restricted admin without org cookie', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [ORG_B, ORG_C],
      allowedIds: [ORG_B, ORG_C],
      tenantId: TENANT,
    })
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: TARGET_USER,
      tenantId: TENANT,
      organizationId: ORG_C,
    })

    const response = await PUT(putRequest(validPayload))
    expect(response.status).toBe(200)
    expect(assertActorCanAccessUserTargetMock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG_B }),
    )
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; organizationIds: string[] | null; userId: string },
    ]
    expect(guardScope.organizationId).toBe(ORG_C)
    expect(guardScope.organizationIds).toEqual([ORG_B, ORG_C])
    expect(guardScope.organizationId).not.toBe(HOME_ORG_A)
    expect(emitNotificationEventMock).toHaveBeenCalledWith(
      'notifications.preference.updated',
      { tenantId: TENANT, organizationId: ORG_C, userId: TARGET_USER },
      { tenantId: TENANT, organizationId: ORG_C },
    )
  })

  it('keeps organizationIds consistent with target organization when multi-org admin has another org selected', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B, ORG_C],
      tenantId: TENANT,
    })
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: TARGET_USER,
      tenantId: TENANT,
      organizationId: ORG_C,
    })

    const response = await PUT(putRequest(validPayload, `om_selected_org=${ORG_B}`))
    expect(response.status).toBe(200)
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; organizationIds: string[] | null; userId: string },
    ]
    expect(guardScope.organizationId).toBe(ORG_C)
    expect(guardScope.organizationIds).toEqual([ORG_C])
    expect(emitNotificationEventMock).toHaveBeenCalledWith(
      'notifications.preference.updated',
      { tenantId: TENANT, organizationId: ORG_C, userId: TARGET_USER },
      { tenantId: TENANT, organizationId: ORG_C },
    )
  })

  it('scopes mutation guard and event to target user organization for tenant-wide admin targeting another org', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: HOME_ORG_A,
      filterIds: [HOME_ORG_A],
      allowedIds: null,
      tenantId: TENANT,
    })
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: TARGET_USER,
      tenantId: TENANT,
      organizationId: ORG_B,
    })

    const response = await PUT(putRequest(validPayload))
    expect(response.status).toBe(200)
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; organizationIds: string[] | null; userId: string },
    ]
    expect(guardScope.organizationId).toBe(ORG_B)
    expect(guardScope.organizationIds).toEqual([ORG_B])
    expect(emitNotificationEventMock).toHaveBeenCalledWith(
      'notifications.preference.updated',
      { tenantId: TENANT, organizationId: ORG_B, userId: TARGET_USER },
      { tenantId: TENANT, organizationId: ORG_B },
    )
  })

  it('supports superadmin under __all__ targeting an org-less user without fabricating an org id', async () => {
    authState.auth = { sub: ACTOR_USER, tenantId: TENANT, orgId: null, isSuperAdmin: true }
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT,
    })
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: TARGET_USER,
      tenantId: TENANT,
      organizationId: null,
    })

    const response = await PUT(putRequest(validPayload, 'om_selected_org=__all__'))
    expect(response.status).toBe(200)
    const [, guardScope] = runGuardedNotificationWriteMock.mock.calls[0] as unknown[] as [
      unknown,
      { tenantId: string; organizationId: string | null; organizationIds: string[] | null; userId: string },
    ]
    expect(guardScope).toEqual({
      tenantId: TENANT,
      organizationId: null,
      organizationIds: null,
      userId: ACTOR_USER,
    })
    expect(emitNotificationEventMock).toHaveBeenCalledWith(
      'notifications.preference.updated',
      { tenantId: TENANT, organizationId: null, userId: TARGET_USER },
      { tenantId: null, organizationId: null },
    )
  })

  it('skips event emission on no-op writes', async () => {
    setPreferencesMock.mockResolvedValueOnce(0)
    const response = await PUT(putRequest(validPayload, `om_selected_org=${ORG_B}`))
    expect(response.status).toBe(200)
    expect(emitNotificationEventMock).not.toHaveBeenCalled()
  })

  it('fails closed with 422 without clearing cookie on PUT when selectionRejected is true', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT,
      selectionRejected: true,
    })

    const response = await PUT(putRequest(validPayload, `om_selected_org=${ORG_C}`))
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBeNull()
    const body = (await response.json()) as { code?: string }
    expect(body.code).toBe('organization_selection_invalid')
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(setPreferencesMock).not.toHaveBeenCalled()
    expect(emitNotificationEventMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 without clearing cookie on PUT when rejected by feature scope', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B],
      tenantId: TENANT,
      selectionRejected: true,
    })
    isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)

    const response = await PUT(putRequest(validPayload, `om_selected_org=${HOME_ORG_A}`))
    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(emitNotificationEventMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on PUT when organization scope is explicitly empty', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT,
    })

    const response = await PUT(putRequest(validPayload))
    expect(response.status).toBe(403)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(setPreferencesMock).not.toHaveBeenCalled()
    expect(emitNotificationEventMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 on PUT when assertActorCanAccessUserTarget denies target user', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: TARGET_USER,
      tenantId: TENANT,
      organizationId: HOME_ORG_A,
    })
    assertActorCanAccessUserTargetMock.mockRejectedValueOnce(forbidden('Not authorized to access this user.'))

    const response = await PUT(putRequest(validPayload, `om_selected_org=${ORG_B}`))
    expect(response.status).toBe(403)
    expect(runGuardedNotificationWriteMock).not.toHaveBeenCalled()
    expect(setPreferencesMock).not.toHaveBeenCalled()
    expect(emitNotificationEventMock).not.toHaveBeenCalled()
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })
})
