import { getAiKeyOwnerAuth, getAiRequestAuth, getAiRequestContainer } from '../request-scope'
import { resolveAuthorizedOrganizationIdForRequest, resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'staff', orgId: 'home', tenantId: 'tenant' })),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn(async () => ({})) }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => 'selected'),
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ filterIds: ['selected'] })),
}))

describe('AI request scope', () => {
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

  it('retains explicit organization selection and rejects an empty owner scope', async () => {
    const request = new Request('http://localhost/api/ai_assistant/mcp-key')
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      tenantId: 'tenant', selectedId: 'selected', allowedIds: ['selected'], filterIds: ['selected'],
    })
    expect(await getAiKeyOwnerAuth(request)).toMatchObject({ orgId: 'selected' })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      tenantId: 'tenant', selectedId: null, allowedIds: [], filterIds: [],
    })
    expect(await getAiKeyOwnerAuth(request)).toBeNull()
  })
})
