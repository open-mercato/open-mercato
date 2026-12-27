const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_B = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const ORPHAN_ID = '44444444-4444-4444-8444-444444444444'

const runRouteMutationGuardsMock = jest.fn()
const resolveOrganizationScopeMock = jest.fn()
const scanOrphansMock = jest.fn()
const adoptOrphansMock = jest.fn()
const invalidateCrudCacheMock = jest.fn(async () => {})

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
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: (...args: unknown[]) => invalidateCrudCacheMock(...args),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeMock(...args),
}))
jest.mock('../../../../../lib/reconcile', () => ({
  scanOrphanedCustomerGroupReferences: (...args: unknown[]) => scanOrphansMock(...args),
  adoptOrphanedCustomerGroups: (...args: unknown[]) => adoptOrphansMock(...args),
}))

import { POST } from '../route'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'

const mockAuth = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const mockContainer = createRequestContainer as jest.MockedFunction<typeof createRequestContainer>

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
      if (name === 'em') return {}
      throw new Error(`unexpected resolve: ${name}`)
    },
  } as never)
})

describe('POST /api/customer_groups/customer-groups/reconcile/adopt', () => {
  it('rejects an org-restricted caller with 403 before scanning or adopting orphans', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT_ID,
    })

    const res = await POST(new Request('http://localhost/api/customer_groups/customer-groups/reconcile/adopt', { method: 'POST' }))

    expect(res.status).toBe(403)
    expect(runRouteMutationGuardsMock).not.toHaveBeenCalled()
    expect(scanOrphansMock).not.toHaveBeenCalled()
    expect(adoptOrphansMock).not.toHaveBeenCalled()
  })

  it('allows an unrestricted caller even when a specific organization is selected', async () => {
    resolveOrganizationScopeMock.mockResolvedValueOnce({
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    scanOrphansMock.mockResolvedValueOnce([{ groupId: ORPHAN_ID, tenantId: TENANT_ID }])
    adoptOrphansMock.mockResolvedValueOnce([{ groupId: ORPHAN_ID, tenantId: TENANT_ID, code: 'orphan-44444444' }])

    const res = await POST(new Request('http://localhost/api/customer_groups/customer-groups/reconcile/adopt', { method: 'POST' }))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ ok: true, adoptedCount: 1 })
    expect(adoptOrphansMock).toHaveBeenCalledTimes(1)
  })
})
