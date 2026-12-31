const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const GROUP_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const GROUP_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const runRouteMutationGuardsMock = jest.fn()
const resolveOrganizationScopeMock = jest.fn()
const commandExecuteMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuardsMock(...args),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeMock(...args),
}))

import { POST } from '../route'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { conflict, forbidden } from '@open-mercato/shared/lib/crud/errors'

const mockAuth = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const mockContainer = createRequestContainer as jest.MockedFunction<typeof createRequestContainer>

function reorderRequest(ids: string[]) {
  return new Request('http://localhost/api/customer_groups/customer-groups/reorder', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids }),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockAuth.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_B } as never)
  runRouteMutationGuardsMock.mockResolvedValue({
    ok: true,
    modifiedPayload: undefined,
    runAfterSuccess: jest.fn(async () => {}),
  })
  mockContainer.mockResolvedValue({
    resolve: (name: string) => {
      if (name === 'commandBus') return { execute: commandExecuteMock }
      throw new Error(`unexpected resolve: ${name}`)
    },
  } as never)
})

describe('POST /api/customer_groups/customer-groups/reorder', () => {
  it('resolves organizationScope and passes it to the reorder command', async () => {
    const scope = { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: null, tenantId: TENANT_ID }
    resolveOrganizationScopeMock.mockResolvedValueOnce(scope)
    commandExecuteMock.mockResolvedValueOnce({ result: undefined, logEntry: null })

    const res = await POST(reorderRequest([GROUP_B, GROUP_A]))

    expect(res.status).toBe(200)
    expect(commandExecuteMock).toHaveBeenCalledWith(
      'customer_groups.groups.reorder',
      expect.objectContaining({
        ctx: expect.objectContaining({
          organizationScope: scope,
          selectedOrganizationId: ORG_B,
          organizationIds: [ORG_B],
        }),
      }),
    )
  })

  it('returns 409 when the reorder command rejects out-of-scope members and 403 when org-restricted', async () => {
    resolveOrganizationScopeMock.mockResolvedValue({
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT_ID,
    })

    commandExecuteMock.mockRejectedValueOnce(conflict('members outside scope'))
    const conflictRes = await POST(reorderRequest([GROUP_A, GROUP_B]))
    expect(conflictRes.status).toBe(409)

    commandExecuteMock.mockRejectedValueOnce(forbidden('all orgs required'))
    const forbiddenRes = await POST(reorderRequest([GROUP_B]))
    expect(forbiddenRes.status).toBe(403)
  })
})
