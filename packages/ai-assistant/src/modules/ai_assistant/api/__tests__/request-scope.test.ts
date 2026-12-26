import { getAiRequestAuth, getAiRequestContainer } from '../request-scope'
import { resolveAuthorizedOrganizationIdForRequest, resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'staff', orgId: 'home', tenantId: 'tenant' }),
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
})
