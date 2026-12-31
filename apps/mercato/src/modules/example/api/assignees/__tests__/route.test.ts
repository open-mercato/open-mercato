/** @jest-environment node */

const emitEvent = jest.fn(async () => undefined)
const getAuthFromRequest = jest.fn()
const resolveOrganizationScopeForRequest = jest.fn()
const resolveAuthorizedOrganizationIdForRequest = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequest(...(args as [])),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequest(...(args as [])),
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => resolveAuthorizedOrganizationIdForRequest(...(args as [])),
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'eventBus') return { emitEvent }
      throw new Error(`Unexpected container resolve: ${name}`)
    },
  })),
}))

import { GET, POST } from '../route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const foreignOrganizationId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const foreignUserId = '55555555-5555-4555-8555-555555555555'

function makeRequest(data: Record<string, unknown>): Request {
  return new Request('http://localhost/api/example/assignees', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  })
}

describe('POST /api/example/assignees event probe scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequest.mockResolvedValue({
      sub: userId,
      tenantId,
      orgId: organizationId,
      roles: ['admin'],
    })
    resolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
      tenantId,
    })
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValue(organizationId)
  })

  it.each([
    ['foreign organization', { organizationId: foreignOrganizationId }],
    ['foreign organization list', { organizationIds: [organizationId, foreignOrganizationId] }],
    ['foreign recipient user', { recipientUserId: foreignUserId }],
    ['foreign recipient user list', { recipientUserIds: [userId, foreignUserId] }],
    ['foreign recipient role', { recipientRoleId: 'employee' }],
    ['foreign recipient role list', { recipientRoleIds: ['admin', 'employee'] }],
  ])('rejects %s targeting without emitting', async (_label, targeting) => {
    const response = await POST(makeRequest({
      eventId: 'example.todo.updated',
      payload: { probeId: 'scope-probe' },
      ...targeting,
    }))

    expect(response.status).toBe(403)
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it.each([
    ['tenant scope', { tenantId: foreignOrganizationId }],
    ['organization scope', { organizationId: foreignOrganizationId }],
    ['organization list', { organizationIds: [foreignOrganizationId] }],
    ['recipient user', { recipientUserId: foreignUserId }],
    ['recipient user list', { recipientUserIds: [foreignUserId] }],
    ['recipient role', { recipientRoleId: 'employee' }],
    ['recipient role list', { recipientRoleIds: ['employee'] }],
    ['todo identity', { id: 'forged-todo-id' }],
  ])('rejects nested payload-authored %s', async (_label, reservedPayload) => {
    const response = await POST(makeRequest({
      eventId: 'example.todo.deleted',
      payload: { probeId: 'nested-scope-probe', ...reservedPayload },
    }))

    expect(response.status).toBe(403)
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('emits valid same-scope probes with trusted scope and no persistent inline subscribers', async () => {
    const response = await POST(makeRequest({
      eventId: 'example.todo.updated',
      organizationId,
      organizationIds: [organizationId],
      recipientUserId: userId,
      recipientUserIds: [userId],
      recipientRoleId: 'admin',
      recipientRoleIds: ['admin'],
      payload: { probeId: 'valid-scope-probe' },
    }))

    expect(response.status).toBe(200)
    expect(emitEvent).toHaveBeenCalledWith(
      'example.todo.updated',
      {
        probeId: 'valid-scope-probe',
        tenantId,
        organizationId,
        organizationIds: [organizationId],
        recipientUserId: userId,
        recipientUserIds: [userId],
        recipientRoleId: 'admin',
        recipientRoleIds: ['admin'],
      },
      {
        persistent: false,
        skipPersistentSubscribersInline: true,
        tenantId,
        organizationId,
      },
    )
  })

  it('requires an authenticated organization scope', async () => {
    getAuthFromRequest.mockResolvedValue({ sub: userId, tenantId, orgId: null, roles: ['admin'] })
    resolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId,
    })
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValue(null)

    const response = await POST(makeRequest({ eventId: 'example.todo.updated' }))

    expect(response.status).toBe(403)
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('scopes emitted probe events to the authorized selected organization rather than home auth.orgId', async () => {
    resolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: foreignOrganizationId,
      filterIds: [foreignOrganizationId],
      allowedIds: [foreignOrganizationId],
      tenantId,
    })
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValue(foreignOrganizationId)

    const homeTargetResponse = await POST(makeRequest({
      eventId: 'example.todo.updated',
      organizationId,
    }))
    expect(homeTargetResponse.status).toBe(403)
    expect(emitEvent).not.toHaveBeenCalled()

    const selectedTargetResponse = await POST(makeRequest({
      eventId: 'example.todo.updated',
      organizationId: foreignOrganizationId,
      payload: { probeId: 'selected-org-probe' },
    }))
    expect(selectedTargetResponse.status).toBe(200)
    expect(emitEvent).toHaveBeenCalledWith(
      'example.todo.updated',
      {
        probeId: 'selected-org-probe',
        tenantId,
        organizationId: foreignOrganizationId,
      },
      {
        persistent: false,
        skipPersistentSubscribersInline: true,
        tenantId,
        organizationId: foreignOrganizationId,
      },
    )
  })

  it('fails closed with 422 without clearing cookie on rejected POST selection', async () => {
    resolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [organizationId],
      tenantId,
      selectionRejected: true,
    })

    const response = await POST(makeRequest({ eventId: 'example.todo.updated' }))

    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toBeNull()
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('enforces authorized organization scope on GET /api/example/assignees', async () => {
    const okResponse = await GET(new Request('http://localhost/api/example/assignees?q=alice'))
    expect(okResponse.status).toBe(200)
    await expect(okResponse.json()).resolves.toEqual({
      items: [{ value: 'u_123', label: 'Alice Johnson' }],
    })

    resolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [organizationId],
      tenantId,
      selectionRejected: true,
    })
    const rejectedResponse = await GET(new Request('http://localhost/api/example/assignees'))
    expect(rejectedResponse.status).toBe(422)
    expect(rejectedResponse.headers.get('set-cookie')).toContain('om_selected_org=;')

    resolveOrganizationScopeForRequest.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })
    const emptyScopeResponse = await GET(new Request('http://localhost/api/example/assignees'))
    expect(emptyScopeResponse.status).toBe(403)
  })
})
