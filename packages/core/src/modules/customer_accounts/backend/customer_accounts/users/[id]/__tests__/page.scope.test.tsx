/** @jest-environment node */
import type { ReactElement } from 'react'

const mockHeaders = jest.fn()
const mockCookies = jest.fn()
const mockGetStaffAuthForServerRender = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockResolveFeatureCheckContext = jest.fn()
const mockUserHasAllFeatures = jest.fn()

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: () => mockCookies(),
}))

jest.mock('@open-mercato/shared/lib/auth/server-render', () => ({
  getStaffAuthForServerRender: () => mockGetStaffAuthForServerRender(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (...args: unknown[]) => mockResolveFeatureCheckContext(...args),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: unknown }) => children,
  PageBody: ({ children }: { children: unknown }) => children,
}))

jest.mock('../PortalUserDetailPageClient', () => ({
  PortalUserDetailPageClient: () => null,
}))

import CustomerUserDetailPage from '../page'

function extractClientProps(element: ReactElement): Record<string, unknown> {
  const pageBody = (element.props as { children: ReactElement }).children
  const client = (pageBody.props as { children: ReactElement }).children
  return client.props as Record<string, unknown>
}

describe('CustomerUserDetailPage selected-organization scope check', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockHeaders.mockResolvedValue(new Headers({ host: 'app.example.com' }))
    mockCookies.mockResolvedValue({ get: jest.fn() })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
        return null
      },
    })
  })

  it('checks customer_accounts.manage in the selected organization instead of raw auth.orgId', async () => {
    mockGetStaffAuthForServerRender.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'home-org',
    })
    mockResolveFeatureCheckContext.mockResolvedValue({
      organizationId: 'selected-org',
      scope: { tenantId: 'tenant-1', selectionRejected: false },
      allowedOrganizationIds: ['selected-org'],
      outsideScope: false,
    })
    mockUserHasAllFeatures.mockResolvedValue(true)

    const result = await CustomerUserDetailPage({ params: { id: 'portal-user-1' } })

    expect(mockUserHasAllFeatures).toHaveBeenCalledWith('user-1', ['customer_accounts.manage'], {
      tenantId: 'tenant-1',
      organizationId: 'selected-org',
    })
    expect(extractClientProps(result)).toMatchObject({ canManage: true })
  })

  it('fails closed when the selected organization is rejected or outside scope', async () => {
    mockGetStaffAuthForServerRender.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'home-org',
    })
    mockResolveFeatureCheckContext.mockResolvedValue({
      organizationId: 'selected-org',
      scope: { tenantId: 'tenant-1', selectionRejected: true },
      allowedOrganizationIds: ['home-org'],
      outsideScope: false,
    })

    const result = await CustomerUserDetailPage({ params: { id: 'portal-user-1' } })

    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    expect(extractClientProps(result)).toMatchObject({ canManage: false })
  })
})
