/** @jest-environment node */

const mockEm = { fork: jest.fn() }
const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return mockEm
    throw new Error(`Unknown dependency: ${name}`)
  }),
}
const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

import { resolveCustomersRequestContext } from '../../../lib/interactionRequestContext'

const TENANT_ID = '123e4567-e89b-41d3-a456-426614174010'
const HOME_ORG = '123e4567-e89b-41d3-a456-426614174001'
const OTHER_ORG = '123e4567-e89b-41d3-a456-426614174002'

describe('resolveCustomersRequestContext preserveScopeSelection option', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
  })

  it('preserves null selectedId and selectionRejected without falling back to unauthorized home auth.orgId', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG,
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [OTHER_ORG],
      allowedIds: [OTHER_ORG],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const ctx = await resolveCustomersRequestContext(
      new Request('http://localhost/api/customers/activities'),
      { preserveScopeSelection: true },
    )

    expect(ctx.selectedOrganizationId).toBeNull()
    expect(ctx.organizationIds).toEqual([OTHER_ORG])
    expect(ctx.scope.selectionRejected).toBe(true)
  })

  it('preserves null selectedId and null filterIds for unrestricted non-superadmin under All organizations', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-unrestricted',
      tenantId: TENANT_ID,
      orgId: HOME_ORG,
      isSuperAdmin: false,
    })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    const ctx = await resolveCustomersRequestContext(
      new Request('http://localhost/api/customers/activities'),
      { preserveScopeSelection: true },
    )

    expect(ctx.selectedOrganizationId).toBeNull()
    expect(ctx.organizationIds).toBeNull()
  })
})
