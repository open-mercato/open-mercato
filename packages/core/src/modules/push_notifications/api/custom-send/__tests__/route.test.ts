/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '99999999-9999-4999-8999-999999999999'
const orgA = '22222222-2222-4222-8222-222222222221'
const orgB = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const recipientUserId = '44444444-4444-4444-8444-444444444444'

const sendCustomPushMock = jest.fn()
const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const resolveAuthorizedOrganizationIdForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn()
const bridgeLegacyGuardMock = jest.fn(() => null)
const runMutationGuardsMock = jest.fn(async () => ({ ok: true, afterSuccessCallbacks: [] }))

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'pushNotificationService') {
      return { sendCustomPush: sendCustomPushMock }
    }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => resolveAuthorizedOrganizationIdForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-registry', () => ({
  bridgeLegacyGuard: (...args: unknown[]) => bridgeLegacyGuardMock(...args),
  runMutationGuards: (...args: unknown[]) => runMutationGuardsMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

import { POST } from '../route'
import { CUSTOM_SEND_NO_DEVICES_WARNING } from '../../../data/validators'

function post(body: Record<string, unknown>, headers?: Record<string, string>): Promise<Response> {
  return POST(
    new Request('http://localhost/api/push_notifications/custom-send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(headers ?? {}) },
      body: JSON.stringify(body),
    }),
  )
}

describe('push_notifications custom-send route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValue(orgB)
    bridgeLegacyGuardMock.mockReturnValue(null)
    runMutationGuardsMock.mockResolvedValue({ ok: true, afterSuccessCallbacks: [] })
    getAuthFromRequestMock.mockResolvedValue({
      sub: userId,
      tenantId,
      orgId: orgA,
      features: ['push_notifications.send_custom'],
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: orgB,
      filterIds: [orgB],
      allowedIds: [orgB],
    })
  })

  it('surfaces an explicit warning (not a silent success) when nothing was enqueued in scope', async () => {
    sendCustomPushMock.mockResolvedValue({ enqueued: 0 })

    const response = await post({ recipientUserId, title: 'Hello' })

    // 200 (not 201) — nothing was created; the warning body conveys the no-op.
    expect(response.status).toBe(200)
    const payload = await response.json()
    expect(payload.enqueued).toBe(0)
    expect(payload).toMatchObject({ matched: 0, failed: 0 })
    expect(payload.warning).toBe(CUSTOM_SEND_NO_DEVICES_WARNING)
    expect(typeof payload.message).toBe('string')
    expect(payload.message.length).toBeGreaterThan(0)
    expect(sendCustomPushMock).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId: orgB,
      userId: recipientUserId,
    }))
  })

  it('distinguishes a queue outage from no matching devices without changing the zero-enqueued status', async () => {
    sendCustomPushMock.mockResolvedValue({ matched: 2, enqueued: 0, failed: 2 })
    const response = await post({ recipientUserId, title: 'Hello' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      matched: 2, enqueued: 0, failed: 2, error: 'enqueue_failed', message: expect.any(String),
    })
  })

  it('surfaces partial queue failures without encouraging a replay to all devices', async () => {
    sendCustomPushMock.mockResolvedValue({ matched: 2, enqueued: 1, failed: 1 })
    const response = await post({ recipientUserId, title: 'Hello' })
    expect(response.status).toBe(201)
    expect(await response.json()).toEqual({
      matched: 2, enqueued: 1, failed: 1, warning: 'partial_enqueue_failure', message: expect.any(String),
    })
  })

  it('accepts a legacy service result with only an enqueued count', async () => {
    sendCustomPushMock.mockResolvedValue({ enqueued: 2 })

    const response = await post({ recipientUserId, title: 'Hello' })

    expect(response.status).toBe(201)
    const payload = await response.json()
    expect(payload.enqueued).toBe(2)
    expect(payload).toMatchObject({ matched: 2, failed: 0 })
    expect(payload.warning).toBeUndefined()
    expect(payload.message).toBeUndefined()
  })

  it('uses authorized selected org (orgB) for mutation guards and push service rather than home auth.orgId (orgA)', async () => {
    sendCustomPushMock.mockResolvedValue({ matched: 1, enqueued: 1, failed: 0 })

    const response = await post({ recipientUserId, title: 'Scoped send' }, { cookie: `om_selected_org=${orgB}` })

    expect(response.status).toBe(201)
    expect(bridgeLegacyGuardMock).toHaveBeenCalledWith(
      container,
      expect.objectContaining({ tenantId, selectedId: orgB, filterIds: [orgB], allowedIds: [orgB] }),
      undefined,
      undefined,
    )
    expect(runMutationGuardsMock).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        tenantId,
        organizationId: orgB,
        userId,
      }),
      expect.any(Object),
    )
    expect(sendCustomPushMock).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId: orgB,
    }))
  })

  it('rejects body smuggling of organizationId or tenantId with 400 without calling sendCustomPush', async () => {
    const resOrg = await post({ recipientUserId, title: 'Smuggle org', organizationId: orgA })
    expect(resOrg.status).toBe(400)
    expect(sendCustomPushMock).not.toHaveBeenCalled()

    const resTenant = await post({ recipientUserId, title: 'Smuggle tenant', tenantId: otherTenantId })
    expect(resTenant.status).toBe(400)
    expect(sendCustomPushMock).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid without clearing cookie on rejected POST selection', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: null,
      filterIds: [orgA],
      allowedIds: [orgA],
      selectionRejected: true,
    })

    const response = await post({ recipientUserId, title: 'Stale' }, { cookie: 'om_selected_org=99999999-9999-4999-8999-999999999999' })

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(sendCustomPushMock).not.toHaveBeenCalled()
  })

  it('returns 403 when selection was rejected by feature scope', async () => {
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(true)
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: [orgB],
      selectionRejected: true,
    })

    const response = await post({ recipientUserId, title: 'Feature rejected' }, { cookie: `om_selected_org=${orgA}` })

    expect(response.status).toBe(403)
    expect(sendCustomPushMock).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when __all__ is selected', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })

    const response = await post({ recipientUserId, title: 'All orgs' }, { cookie: 'om_selected_org=__all__' })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(sendCustomPushMock).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when scope is unresolved (never falls back to auth.orgId)', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue(null)

    const response = await post({ recipientUserId, title: 'No scope' })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(sendCustomPushMock).not.toHaveBeenCalled()
  })

  it('returns 403 on explicitly empty organization scope', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: [],
    })

    const response = await post({ recipientUserId, title: 'Empty scope' })

    expect(response.status).toBe(403)
    expect(sendCustomPushMock).not.toHaveBeenCalled()
  })

  it('returns 403 when scope tenant differs from non-superadmin auth.tenantId', async () => {
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: otherTenantId,
      selectedId: orgB,
      filterIds: [orgB],
      allowedIds: [orgB],
    })

    const response = await post({ recipientUserId, title: 'Cross tenant' })

    expect(response.status).toBe(403)
    expect(sendCustomPushMock).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required for a superadmin switched to a foreign tenant with no org cookie', async () => {
    getAuthFromRequestMock.mockResolvedValue({
      sub: userId,
      tenantId: otherTenantId,
      actorTenantId: tenantId,
      orgId: orgA,
      isSuperAdmin: true,
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: otherTenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })

    const response = await post({ recipientUserId, title: 'Foreign tenant no cookie' })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(sendCustomPushMock).not.toHaveBeenCalled()
  })

  it('allows superadmin with auth.tenantId=null when scope resolves a valid switched tenant and org', async () => {
    sendCustomPushMock.mockResolvedValue({ matched: 1, enqueued: 1, failed: 0 })
    getAuthFromRequestMock.mockResolvedValue({
      sub: userId,
      tenantId: null,
      orgId: null,
      isSuperAdmin: true,
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId: otherTenantId,
      selectedId: orgB,
      filterIds: [orgB],
      allowedIds: null,
    })

    const response = await post({ recipientUserId, title: 'Superadmin switched tenant' }, { cookie: `om_selected_org=${orgB}` })

    expect(response.status).toBe(201)
    expect(sendCustomPushMock).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: otherTenantId,
      organizationId: orgB,
    }))
  })
})
