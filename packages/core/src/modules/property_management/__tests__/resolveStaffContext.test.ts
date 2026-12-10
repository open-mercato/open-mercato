/** @jest-environment node */
const getAuthFromRequest = jest.fn()
const createRequestContainer = jest.fn()
const resolveOrganizationScopeForRequest = jest.fn()
const permittedBuildingIds = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({ resolveOrganizationScopeForRequest }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key })),
}))
jest.mock('../lib/buildingAccess', () => ({ permittedBuildingIds }))

import { resolveStaffContext } from '../api/routeContext'

const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }

describe('resolveStaffContext', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    createRequestContainer.mockResolvedValue({ resolve: () => ({ fork: () => ({}) }) })
    resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'], tenantId: 'tenant-1' })
    permittedBuildingIds.mockResolvedValue(null)
  })

  it('reuses the authenticated actor handed over by the dispatcher', async () => {
    const context = await resolveStaffContext(new Request('http://localhost/api/property_management/settings'), { auth })
    expect(getAuthFromRequest).not.toHaveBeenCalled()
    expect(context.userId).toBe('user-1')
    expect(context.tenantId).toBe('tenant-1')
    expect(context.organizationId).toBe('org-1')
  })

  it('falls back to resolving the actor from the request when no dispatcher context is given', async () => {
    getAuthFromRequest.mockResolvedValue(auth)
    const context = await resolveStaffContext(new Request('http://localhost/api/property_management/settings'))
    expect(getAuthFromRequest).toHaveBeenCalledTimes(1)
    expect(context.userId).toBe('user-1')
  })
})
