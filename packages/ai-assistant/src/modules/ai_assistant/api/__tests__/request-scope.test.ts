import {
  getAiKeyOwnerAuth,
  getAiRequestAuth,
  getAiRequestContainer,
  resolveAuthorizedMcpKeyOrganizationId,
} from '../request-scope'
import { resolveAuthorizedOrganizationIdForRequest, resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'staff', orgId: 'home', tenantId: 'tenant' })),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn(async () => ({})) }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => 'selected'),
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ filterIds: ['selected'] })),
}))

describe('AI request scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'staff', orgId: 'home', tenantId: 'tenant' })
    jest.mocked(resolveAuthorizedOrganizationIdForRequest).mockResolvedValue('selected')
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      tenantId: 'tenant',
      selectedId: 'selected',
      allowedIds: ['selected'],
      filterIds: ['selected'],
    })
  })

  it('uses the authorized selection for data and audit queries, sharing just this request container', async () => {
    const request = new Request('http://localhost/api/ai_assistant/usage/daily')
    const auth = await getAiRequestAuth(request, true)
    expect(auth).toMatchObject({ orgId: 'selected', filterIds: ['selected'], tenantId: 'tenant', sub: 'staff' })
    expect(resolveAuthorizedOrganizationIdForRequest).toHaveBeenCalledWith({
      container: await getAiRequestContainer(request), request, auth: expect.objectContaining({ orgId: 'home' }),
    })
    expect(createRequestContainer).toHaveBeenCalledTimes(1)
    expect(await getAiRequestContainer(new Request(request))).not.toBe(await getAiRequestContainer(request))
  })

  it('denies a rejected or empty audit selection', async () => {
    const request = new Request('http://localhost/api/ai_assistant/moderation-flags')
    for (const scope of [{ filterIds: [] }, { filterIds: ['home'], selectionRejected: true }]) {
      jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce(scope as never)
      expect(await getAiRequestAuth(request, true)).toBeNull()
    }
  })

  it('keeps an unassigned MCP owner unassigned when authorization falls back to the first allowed organization', async () => {
    const request = new Request('http://localhost/api/ai_assistant/mcp-key')
    jest.mocked(getAuthFromRequest).mockResolvedValueOnce({ sub: 'staff', tenantId: 'tenant', orgId: null })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      tenantId: 'tenant', selectedId: null, allowedIds: ['selected'], filterIds: ['selected'],
    })
    expect(await getAiKeyOwnerAuth(request)).toMatchObject({ sub: 'staff', tenantId: 'tenant', orgId: null })
    expect(resolveAuthorizedOrganizationIdForRequest).toHaveBeenCalledWith(expect.objectContaining({ request }))
  })

  it('preserves a superadmin actorOrgId under All organizations instead of dropping it to null', async () => {
    const request = new Request('http://localhost/api/ai_assistant/mcp-key')
    const container = await getAiRequestContainer(request)
    jest.mocked(resolveAuthorizedOrganizationIdForRequest).mockResolvedValueOnce('actor-home-org')
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      tenantId: 'tenant', selectedId: null, allowedIds: null, filterIds: null,
    })

    const organizationId = await resolveAuthorizedMcpKeyOrganizationId({
      container,
      auth: {
        sub: 'superadmin',
        tenantId: 'tenant',
        orgId: null,
        actorOrgId: 'actor-home-org',
        actorTenantId: 'tenant',
        isSuperAdmin: true,
      },
      request,
    })

    expect(organizationId).toBe('actor-home-org')
  })

  it('retains explicit organization selection and rejects empty or invalid owner scopes with typed HTTP errors', async () => {
    const request = new Request('http://localhost/api/ai_assistant/mcp-key')
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      tenantId: 'tenant', selectedId: 'selected', allowedIds: ['selected'], filterIds: ['selected'],
    })
    expect(await getAiKeyOwnerAuth(request)).toMatchObject({ orgId: 'selected' })

    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      tenantId: 'tenant', selectedId: null, allowedIds: [], filterIds: [],
    })
    await expect(getAiKeyOwnerAuth(request)).rejects.toMatchObject({ status: 403 })

    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      tenantId: 'tenant', selectedId: null, allowedIds: null, filterIds: [], selectionRejected: true,
    })
    await expect(getAiKeyOwnerAuth(request)).rejects.toBeInstanceOf(CrudHttpError)

    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      tenantId: 'tenant', selectedId: null, allowedIds: ['selected'], filterIds: [], selectionRejected: true,
    })
    await expect(getAiKeyOwnerAuth(request)).rejects.toMatchObject({
      status: 422,
      body: { code: 'organization_selection_invalid' },
    })
  })
})
