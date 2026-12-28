/**
 * Tests for POST /api/ai_assistant/mcp-key.
 *
 * The route creates a persistent MCP API key that inherits the calling user's
 * roles. These tests pin the security-critical behavior: the key carries
 * exactly the caller's own roles (no escalation), binds organizationId to the
 * authorized request organization scope (never raw home auth.orgId when a
 * different authorized org is selected), fails closed on rejected or empty org
 * scopes, and rejects API-key or tenant-less callers.
 */

const authMock = jest.fn()
const createRequestContainerMock = jest.fn()
const createApiKeyMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const resolveAuthorizedOrgMock = jest.fn()
const resolveOrgScopeMock = jest.fn()
const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => resolveAuthorizedOrgMock(...args),
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrgScopeMock(...args),
}))

jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  createApiKey: (...args: unknown[]) => createApiKeyMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({
  UserRole: class UserRole {},
}))

jest.mock('../../../lib/report-ai-assistant-error', () => ({
  reportAiAssistantError: (...args: unknown[]) => reportErrorMock(...args),
}))

import type { NextRequest } from 'next/server'
import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { POST } from '../route'

function buildRequest(body: unknown, headers?: Record<string, string>): NextRequest {
  return new Request('http://localhost/api/ai_assistant/mcp-key', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(headers ?? {}) },
  }) as unknown as NextRequest
}

describe('POST /api/ai_assistant/mcp-key', () => {
  let consoleErrorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    authMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => (name === 'em' ? {} : null),
    })
    resolveAuthorizedOrgMock.mockResolvedValue('org-1')
    resolveOrgScopeMock.mockResolvedValue({
      tenantId: 'tenant-1',
      selectedId: 'org-1',
      allowedIds: ['org-1'],
      filterIds: ['org-1'],
    })
    findWithDecryptionMock.mockResolvedValue([
      { role: { id: 'role-a' } },
      { role: { id: 'role-b' } },
    ])
    createApiKeyMock.mockImplementation(async (_em: unknown, input: {
      name: string
      tenantId: string | null
      organizationId: string | null
    }) => ({
      record: {
        id: 'key-1',
        name: input.name,
        keyPrefix: 'omk_abc1234',
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      },
      secret: 'omk_abc1234.deadbeef',
    }))
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  it('returns 401 when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)

    const response = await POST(buildRequest({ name: 'My MCP Key' }))

    expect(response.status).toBe(401)
    expect(createRequestContainerMock).not.toHaveBeenCalled()
    expect(createApiKeyMock).not.toHaveBeenCalled()
  })

  it('returns 400 when payload fails validation', async () => {
    const response = await POST(buildRequest({ name: '' }))

    expect(response.status).toBe(400)
    expect(createApiKeyMock).not.toHaveBeenCalled()
  })

  it('creates a key carrying exactly the caller\'s own roles (no escalation)', async () => {
    const response = await POST(buildRequest({ name: 'My MCP Key' }))

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const json = (await response.json()) as Record<string, unknown>
    expect(json.secret).toBe('omk_abc1234.deadbeef')
    expect(json.roles).toEqual(['role-a', 'role-b'])

    expect(createApiKeyMock).toHaveBeenCalledTimes(1)
    const [, input] = createApiKeyMock.mock.calls[0]
    expect(input.roles).toEqual(['role-a', 'role-b'])
    expect(input.tenantId).toBe('tenant-1')
    expect(input.organizationId).toBe('org-1')
    expect(input.createdBy).toBe('user-1')
    expect(input.sessionUserId).toBe('user-1')
  })

  it('scopes the key to the authorized selected organization B instead of raw home org A', async () => {
    authMock.mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a' })
    resolveAuthorizedOrgMock.mockResolvedValueOnce('org-b')
    resolveOrgScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: 'org-b',
      allowedIds: ['org-b'],
      filterIds: ['org-b'],
    })

    const request = buildRequest(
      { name: 'Cross-Org MCP Key', organizationId: 'org-a', tenantId: 'foreign-tenant' },
      { cookie: 'om_selected_org=org-b' },
    )
    const response = await POST(request)

    expect(response.status).toBe(200)
    const json = (await response.json()) as Record<string, unknown>
    expect(json.tenantId).toBe('tenant-1')
    expect(json.organizationId).toBe('org-b')

    const [, input] = createApiKeyMock.mock.calls[0]
    expect(input.tenantId).toBe('tenant-1')
    expect(input.organizationId).toBe('org-b')
    expect(input.organizationId).not.toBe('org-a')
  })

  it('scopes the key to the dispatcher-authorized org B even without a selection cookie', async () => {
    authMock.mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a' })
    resolveAuthorizedOrgMock.mockResolvedValueOnce('org-b')
    resolveOrgScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      allowedIds: ['org-b'],
      filterIds: ['org-b'],
    })

    const response = await POST(buildRequest({ name: 'Fallback Org B Key' }))

    expect(response.status).toBe(200)
    const [, input] = createApiKeyMock.mock.calls[0]
    expect(input.organizationId).toBe('org-b')
    expect(input.organizationId).not.toBe('org-a')
  })

  it('fails closed with 422 when selected organization is rejected by scope resolution', async () => {
    authMock.mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a' })
    resolveAuthorizedOrgMock.mockRejectedValueOnce(
      new CrudHttpError(422, {
        error: 'Your selected organization is no longer available.',
        code: 'organization_selection_invalid',
      }),
    )

    const response = await POST(buildRequest({ name: 'Rejected Org Key' }, { cookie: 'om_selected_org=org-c' }))

    expect(response.status).toBe(422)
    const json = (await response.json()) as Record<string, unknown>
    expect(json.code).toBe('organization_selection_invalid')
    expect(createApiKeyMock).not.toHaveBeenCalled()
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 when organization scope is explicitly empty', async () => {
    authMock.mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a' })
    resolveAuthorizedOrgMock.mockRejectedValueOnce(forbidden())

    const response = await POST(buildRequest({ name: 'Empty Scope Key' }))

    expect(response.status).toBe(403)
    expect(createApiKeyMock).not.toHaveBeenCalled()
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('fails closed with 403 when resolved organization falls outside allowedIds for a non-superadmin', async () => {
    authMock.mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a' })
    resolveAuthorizedOrgMock.mockResolvedValueOnce('org-a')
    resolveOrgScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      allowedIds: ['org-b'],
      filterIds: ['org-b'],
    })

    const mismatchResp = await POST(buildRequest({ name: 'Out Of Scope Org A' }))
    expect(mismatchResp.status).toBe(403)

    authMock.mockResolvedValueOnce({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-a' })
    resolveAuthorizedOrgMock.mockResolvedValueOnce(null)
    resolveOrgScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      allowedIds: ['org-b'],
      filterIds: ['org-b'],
    })

    const nullOrgResp = await POST(buildRequest({ name: 'Null Org For Restricted User' }))
    expect(nullOrgResp.status).toBe(403)
    expect(createApiKeyMock).not.toHaveBeenCalled()
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('fails closed with 422 (not 401) for a superadmin with a stale/invalid selected organization cookie', async () => {
    authMock.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: 'org-a',
      actorOrgId: 'org-a',
      actorTenantId: 'tenant-1',
      isSuperAdmin: true,
    })
    resolveAuthorizedOrgMock.mockResolvedValueOnce('org-a')
    resolveOrgScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      allowedIds: null,
      filterIds: [],
      selectionRejected: true,
    })

    const response = await POST(buildRequest({ name: 'Superadmin Stale Cookie' }, { cookie: 'om_selected_org=deleted-org' }))

    expect(response.status).toBe(422)
    const json = (await response.json()) as Record<string, unknown>
    expect(json.code).toBe('organization_selection_invalid')
    expect(createApiKeyMock).not.toHaveBeenCalled()
    expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('preserves superadmin selected org and active actorOrgId under All organizations', async () => {
    authMock.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: 'org-b',
      actorOrgId: 'org-a',
      actorTenantId: 'tenant-1',
      isSuperAdmin: true,
    })
    resolveAuthorizedOrgMock.mockResolvedValueOnce('org-b')
    resolveOrgScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: 'org-b',
      allowedIds: null,
      filterIds: ['org-b'],
    })

    const selectedResp = await POST(buildRequest({ name: 'Superadmin Org B' }))
    expect(selectedResp.status).toBe(200)
    expect(createApiKeyMock.mock.calls[0][1].organizationId).toBe('org-b')

    authMock.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: 'tenant-1',
      orgId: null,
      actorOrgId: 'org-a',
      actorTenantId: 'tenant-1',
      isSuperAdmin: true,
    })
    resolveAuthorizedOrgMock.mockResolvedValueOnce('org-a')
    resolveOrgScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      allowedIds: null,
      filterIds: null,
    })

    const allOrgsResp = await POST(buildRequest({ name: 'Superadmin All Orgs' }))
    expect(allOrgsResp.status).toBe(200)
    expect(createApiKeyMock.mock.calls[1][1].organizationId).toBe('org-a')
  })

  it('preserves null organizationId for a genuinely floating owner without explicit selection', async () => {
    authMock.mockResolvedValueOnce({ sub: 'user-float', tenantId: 'tenant-1', orgId: null })
    resolveAuthorizedOrgMock.mockResolvedValueOnce('org-a')
    resolveOrgScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      allowedIds: ['org-a'],
      filterIds: ['org-a'],
    })

    const response = await POST(buildRequest({ name: 'Floating Owner Key' }))

    expect(response.status).toBe(200)
    expect(createApiKeyMock.mock.calls[0][1].organizationId).toBeNull()
  })

  it('scopes the role lookup to the caller\'s tenant', async () => {
    await POST(buildRequest({}))

    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
    const [, , where, , scope] = findWithDecryptionMock.mock.calls[0]
    expect(where.user).toBe('user-1')
    expect(where.role).toEqual({ tenantId: 'tenant-1', deletedAt: null })
    expect(where.deletedAt).toBeNull()
    expect(scope).toEqual({ tenantId: 'tenant-1', organizationId: null })
  })

  it('refuses to create a key when the caller has no tenant or authenticates with an API key', async () => {
    authMock.mockResolvedValueOnce({ sub: 'user-1', tenantId: null, orgId: null })
    const noTenantResponse = await POST(buildRequest({}))
    expect(noTenantResponse.status).toBe(403)

    authMock.mockResolvedValueOnce({ sub: 'api_key:k1', tenantId: 'tenant-1', orgId: 'org-1', isApiKey: true })
    const apiKeyResponse = await POST(buildRequest({}))
    expect(apiKeyResponse.status).toBe(403)

    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(createApiKeyMock).not.toHaveBeenCalled()
  })

  it('ignores malformed role links when resolving ids', async () => {
    findWithDecryptionMock.mockResolvedValueOnce([
      { role: { id: 'role-a' } },
      { role: null },
      { role: { id: '' } },
      {},
    ])

    await POST(buildRequest({}))

    const [, input] = createApiKeyMock.mock.calls[0]
    expect(input.roles).toEqual(['role-a'])
  })

  it('returns 500 with a generic message when key creation fails', async () => {
    createApiKeyMock.mockRejectedValueOnce(new Error('db down'))

    const response = await POST(buildRequest({}))

    expect(response.status).toBe(500)
    const json = (await response.json()) as Record<string, unknown>
    expect(json.error).toBe('Failed to create MCP API key')
    expect(reportErrorMock).toHaveBeenCalledTimes(1)
  })
})
