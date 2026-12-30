/** @jest-environment node */

import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { POST } from '../route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '12121212-1212-4121-8121-121212121212'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_USER_ID = '66666666-6666-4666-8666-666666666666'
const CHANNEL_ID = '77777777-7777-4777-8777-777777777777'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockReadChannelRow = jest.fn()
const mockFindOne = jest.fn()
const mockCreate = jest.fn()
const mockPersist = jest.fn()
const mockFlush = jest.fn()
const mockEnqueueLifecycleReconcile = jest.fn()
const mockConsumeRateLimit = jest.fn()
const mockGetGrantedFeatures = jest.fn()
const mockHasCalendarProviderAdapter = jest.fn()
const mockReportCalendarRouteError = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (key: string) => {
      if (key === 'em') return { fork: () => ({}) }
      if (key === 'rateLimiterService') return { consume: mockConsumeRateLimit }
      if (key === 'rbacService') return { getGrantedFeatures: mockGetGrantedFeatures }
      return undefined
    },
  }),
}))

jest.mock('../../../../lib/lifecycle', () => ({
  runHubReadCommittedTx: async (
    _em: unknown,
    run: (trx: {
      findOne: typeof mockFindOne
      create: typeof mockCreate
      persist: typeof mockPersist
      flush: typeof mockFlush
    }) => Promise<unknown>,
  ) => run({
    findOne: mockFindOne,
    create: mockCreate,
    persist: mockPersist,
    flush: mockFlush,
  }),
}))

jest.mock('../../../../lib/channel-reader', () => ({
  readChannelRow: (...args: unknown[]) => mockReadChannelRow(...args),
}))

jest.mock('../../../../lib/provider', () => ({
  hasCalendarProviderAdapter: (...args: unknown[]) => mockHasCalendarProviderAdapter(...args),
}))

jest.mock('../../../../lib/queues', () => ({
  enqueueLifecycleReconcile: (...args: unknown[]) => mockEnqueueLifecycleReconcile(...args),
}))

jest.mock('../../../../lib/route-errors', () => ({
  reportCalendarRouteError: (...args: unknown[]) => mockReportCalendarRouteError(...args),
}))

function buildRequest(body: Record<string, unknown> = { channelId: CHANNEL_ID }) {
  return new Request('https://app.example.test/api/calendar_sync/setups/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/calendar_sync/setups/retry organization scope enforcement', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    registerMutationGuards([])
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
    mockConsumeRateLimit.mockResolvedValue({ allowed: true })
    mockGetGrantedFeatures.mockResolvedValue(['calendar_sync.connect'])
    mockHasCalendarProviderAdapter.mockReturnValue(true)
    mockReadChannelRow.mockResolvedValue({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
      userId: USER_ID,
      providerKey: 'google_calendar',
      status: 'connected',
      deletedAt: null,
    })
    mockCreate.mockImplementation((_entity: unknown, data: Record<string, unknown>) => data)
  })

  afterEach(() => {
    registerMutationGuards([])
  })

  it('propagates the authorized selected organization (never raw auth.orgId) to mutation guards and queues retry', async () => {
    const setup = {
      channelId: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
      userId: USER_ID,
      attempts: 3,
      lastAttemptAt: new Date('2026-01-01T00:00:00.000Z'),
      attemptToken: 'tok',
      lastError: 'timeout',
      retryAfterAt: null,
    }
    mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce(setup)

    const validate = jest.fn(async () => ({ ok: true as const, shouldRunAfterSuccess: true }))
    const afterSuccess = jest.fn(async () => {})
    registerMutationGuards([{
      moduleId: 'calendar_sync_scope_test',
      guards: [{
        id: 'calendar_sync_scope_test.guard',
        targetEntity: 'calendar_sync.channel_setup',
        operations: ['update'],
        features: ['calendar_sync.connect'],
        validate,
        afterSuccess,
      }],
    }])

    const res = await POST(buildRequest())

    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ queued: true })
    expect(mockGetGrantedFeatures).toHaveBeenCalledWith(USER_ID, {
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
    })
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
      userId: USER_ID,
      resourceKind: 'calendar_sync.channel_setup',
      resourceId: CHANNEL_ID,
    }))
    expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
      userId: USER_ID,
    }))
    expect(setup.attempts).toBe(0)
    expect(setup.lastError).toBeNull()
    expect(mockEnqueueLifecycleReconcile).toHaveBeenCalledWith({ channelId: CHANNEL_ID, tenantId: TENANT_ID }, undefined)
  })

  it('rejects stale or unavailable organization selection with 422 organization_selection_invalid without clearing cookies or running guards', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })
    const validate = jest.fn(async () => ({ ok: true as const }))
    registerMutationGuards([{
      moduleId: 'calendar_sync_scope_test',
      guards: [{
        id: 'calendar_sync_scope_test.guard',
        targetEntity: 'calendar_sync.channel_setup',
        operations: ['update'],
        validate,
      }],
    }])

    const res = await POST(buildRequest())

    expect(res.status).toBe(422)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await res.json()).toEqual({
      error: 'Your selected organization is no longer available. Please re-select an organization and try again.',
      code: 'organization_selection_invalid',
    })
    expect(validate).not.toHaveBeenCalled()
    expect(mockReadChannelRow).not.toHaveBeenCalled()
    expect(mockConsumeRateLimit).not.toHaveBeenCalled()
    expect(mockEnqueueLifecycleReconcile).not.toHaveBeenCalled()
  })

  it('rejects feature-scope-rejected organization selection with 403 Forbidden', async () => {
    const featureRejectedScope = {
      selectedId: null,
      filterIds: [],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    }
    mockResolveOrganizationScopeForRequest.mockResolvedValue(featureRejectedScope)
    mockIsSelectionRejectedByFeatureScope.mockImplementation((scope: unknown) => scope === featureRejectedScope)

    const res = await POST(buildRequest())

    expect(res.status).toBe(403)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(mockReadChannelRow).not.toHaveBeenCalled()
    expect(mockConsumeRateLimit).not.toHaveBeenCalled()
    expect(mockEnqueueLifecycleReconcile).not.toHaveBeenCalled()
  })

  it('rejects explicitly empty organization scope with 403 Forbidden even when selectionRejected is also set', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const res = await POST(buildRequest())

    expect(res.status).toBe(403)
    expect(mockReadChannelRow).not.toHaveBeenCalled()
    expect(mockConsumeRateLimit).not.toHaveBeenCalled()
    expect(mockEnqueueLifecycleReconcile).not.toHaveBeenCalled()
  })

  it('rejects scope with empty filterIds or mismatched tenantId with 403 Forbidden', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    const emptyFilterRes = await POST(buildRequest())
    expect(emptyFilterRes.status).toBe(403)

    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: OTHER_TENANT_ID,
    })
    const tenantMismatchRes = await POST(buildRequest())
    expect(tenantMismatchRes.status).toBe(403)

    expect(mockReadChannelRow).not.toHaveBeenCalled()
    expect(mockEnqueueLifecycleReconcile).not.toHaveBeenCalled()
  })

  it('rejects inconsistent selectedId outside allowedIds with 403 Forbidden', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: OTHER_ORG_ID,
      filterIds: [OTHER_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const res = await POST(buildRequest())

    expect(res.status).toBe(403)
    expect(mockReadChannelRow).not.toHaveBeenCalled()
    expect(mockEnqueueLifecycleReconcile).not.toHaveBeenCalled()
  })

  it('masks channels belonging to another organization outside the active authorized scope with 404 before guards and rate limiting', async () => {
    mockReadChannelRow.mockResolvedValue({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: HOME_ORG_ID,
      userId: USER_ID,
      providerKey: 'google_calendar',
      status: 'connected',
      deletedAt: null,
    })
    const validate = jest.fn(async () => ({ ok: true as const }))
    registerMutationGuards([{
      moduleId: 'calendar_sync_scope_test',
      guards: [{
        id: 'calendar_sync_scope_test.guard',
        targetEntity: 'calendar_sync.channel_setup',
        operations: ['update'],
        validate,
      }],
    }])

    const res = await POST(buildRequest())

    expect(res.status).toBe(404)
    expect(validate).not.toHaveBeenCalled()
    expect(mockConsumeRateLimit).not.toHaveBeenCalled()
    expect(mockEnqueueLifecycleReconcile).not.toHaveBeenCalled()
  })

  it('masks another user channel with 404 before guards and rate limiting', async () => {
    mockReadChannelRow.mockResolvedValue({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
      userId: OTHER_USER_ID,
      providerKey: 'google_calendar',
      status: 'connected',
      deletedAt: null,
    })
    const validate = jest.fn(async () => ({ ok: true as const }))
    registerMutationGuards([{
      moduleId: 'calendar_sync_scope_test',
      guards: [{
        id: 'calendar_sync_scope_test.guard',
        targetEntity: 'calendar_sync.channel_setup',
        operations: ['update'],
        validate,
      }],
    }])

    const res = await POST(buildRequest())

    expect(res.status).toBe(404)
    expect(validate).not.toHaveBeenCalled()
    expect(mockConsumeRateLimit).not.toHaveBeenCalled()
    expect(mockEnqueueLifecycleReconcile).not.toHaveBeenCalled()
  })

  it('allows retrying an org-less organization_required connection under a valid authorized org scope and passes that org to guards', async () => {
    mockReadChannelRow.mockResolvedValue({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: null,
      userId: USER_ID,
      providerKey: 'google_calendar',
      status: 'connected',
      deletedAt: null,
    })
    mockFindOne.mockResolvedValueOnce({
      channelId: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: null,
      userId: USER_ID,
      lastError: 'organization_required',
    })
    const validate = jest.fn(async () => ({ ok: true as const }))
    registerMutationGuards([{
      moduleId: 'calendar_sync_scope_test',
      guards: [{
        id: 'calendar_sync_scope_test.guard',
        targetEntity: 'calendar_sync.channel_setup',
        operations: ['update'],
        validate,
      }],
    }])

    const res = await POST(buildRequest())

    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ queued: true })
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: SELECTED_ORG_ID,
    }))
    expect(mockEnqueueLifecycleReconcile).toHaveBeenCalledWith({ channelId: CHANNEL_ID, tenantId: TENANT_ID }, undefined)
  })

  it('masks an existing connection pinned to an out-of-scope organization even if the channel row is org-less', async () => {
    mockReadChannelRow.mockResolvedValue({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: null,
      userId: USER_ID,
      providerKey: 'google_calendar',
      status: 'connected',
      deletedAt: null,
    })
    mockFindOne.mockResolvedValueOnce({
      channelId: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: OTHER_ORG_ID,
      userId: USER_ID,
      lastError: null,
    })

    const res = await POST(buildRequest())

    expect(res.status).toBe(404)
    expect(mockEnqueueLifecycleReconcile).not.toHaveBeenCalled()
  })

  it('uses channel.organizationId for mutation guards when an authorized multi-org actor retries under all-orgs scope', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      allowedIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockFindOne.mockResolvedValueOnce({
      channelId: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
      userId: USER_ID,
      lastError: null,
    })
    const validate = jest.fn(async () => ({ ok: true as const }))
    registerMutationGuards([{
      moduleId: 'calendar_sync_scope_test',
      guards: [{
        id: 'calendar_sync_scope_test.guard',
        targetEntity: 'calendar_sync.channel_setup',
        operations: ['update'],
        validate,
      }],
    }])

    const res = await POST(buildRequest())

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ queued: false })
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: SELECTED_ORG_ID,
    }))
    expect(mockEnqueueLifecycleReconcile).not.toHaveBeenCalled()
  })

  it('uses sole allowed organization when home auth.orgId is outside the caller authorized scope', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockReadChannelRow.mockResolvedValue({
      id: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: null,
      userId: USER_ID,
      providerKey: 'google_calendar',
      status: 'connected',
      deletedAt: null,
    })
    mockFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
      channelId: CHANNEL_ID,
      tenantId: TENANT_ID,
      organizationId: null,
      userId: USER_ID,
      attempts: 1,
      retryAfterAt: null,
    })
    const validate = jest.fn(async () => ({ ok: true as const }))
    registerMutationGuards([{
      moduleId: 'calendar_sync_scope_test',
      guards: [{
        id: 'calendar_sync_scope_test.guard',
        targetEntity: 'calendar_sync.channel_setup',
        operations: ['update'],
        validate,
      }],
    }])

    const res = await POST(buildRequest())

    expect(res.status).toBe(202)
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: SELECTED_ORG_ID,
    }))
  })
})
