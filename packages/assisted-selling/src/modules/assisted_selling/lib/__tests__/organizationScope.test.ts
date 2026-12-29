const mockResolveOrganizationScopeForRequest = jest.fn()
const mockReportError = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  organizationIdsFromAssistedSellingScope,
  resolveAssistedSellingOrganizationIds,
} from '../organizationScope'
import { resolveCartService } from '../cartAccess'

const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

function scope(partial: Partial<OrganizationScope>): OrganizationScope {
  return { selectedId: null, filterIds: null, allowedIds: null, tenantId: 'tenant-1', ...partial } as OrganizationScope
}

describe('organizationIdsFromAssistedSellingScope', () => {
  it('maps the resolved scope to a list of organizations', () => {
    expect(organizationIdsFromAssistedSellingScope(null, ORG_A)).toEqual([ORG_A])
    expect(organizationIdsFromAssistedSellingScope(null, null)).toBeNull()
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: null, allowedIds: null }), ORG_A)).toBeNull()
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [ORG_A, ORG_B, ORG_A] }), null)).toEqual([ORG_A, ORG_B])
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [], allowedIds: [ORG_B] }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [], allowedIds: [ORG_A] }), ORG_A)).toEqual([])
  })
  it('preserves empty ACL scope and rejected selections', () => {
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [], allowedIds: [] }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: [], allowedIds: null, selectionRejected: true }), ORG_A)).toEqual([])
    expect(organizationIdsFromAssistedSellingScope(scope({ filterIds: null, allowedIds: [] }), ORG_A)).toEqual([])
  })

})

describe('resolveAssistedSellingOrganizationIds', () => {
  beforeEach(() => {
    mockResolveOrganizationScopeForRequest.mockReset()
    mockReportError.mockReset()
  })

  it('answers 503 organization_scope_unavailable and never falls back to the home organization', async () => {
    mockResolveOrganizationScopeForRequest.mockRejectedValueOnce(new Error('db down'))
    const error = await resolveAssistedSellingOrganizationIds({
      container: {} as never,
      auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: ORG_A } as never,
    }).catch((err: unknown) => err)
    expect(isCrudHttpError(error)).toBe(true)
    expect(error).toMatchObject({ status: 503, body: { code: 'organization_scope_unavailable' } })
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })

  it('uses the selected organization of a resolved scope', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValueOnce(scope({ selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_A, ORG_B] }))
    await expect(
      resolveAssistedSellingOrganizationIds({ container: {} as never, auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: ORG_A } as never }),
    ).resolves.toEqual([ORG_B])
  })
})

describe('resolveCartService', () => {
  it('returns null when cartService is not registered', () => {
    const error = Object.assign(new Error("Could not resolve 'cartService'."), { name: 'AwilixResolutionError' })
    expect(resolveCartService({ resolve: () => { throw error } })).toBeNull()
  })

  it('returns the registered service', () => {
    const service = { getForOrganizations: jest.fn() }
    expect(resolveCartService({ resolve: () => service })).toBe(service)
  })
})
