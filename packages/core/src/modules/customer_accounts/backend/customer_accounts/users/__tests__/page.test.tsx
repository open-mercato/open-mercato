/** @jest-environment node */
import type { ReactElement } from 'react'

const mockHeaders = jest.fn()
const mockCookies = jest.fn()
const mockGetAuthFromCookies = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockResolveAuthorizedOrganizationIdForRequest = jest.fn()

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: () => mockCookies(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromCookies: () => mockGetAuthFromCookies(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: () => mockCreateRequestContainer(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    mockResolveAuthorizedOrganizationIdForRequest(...args),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: unknown }) => children,
  PageBody: ({ children }: { children: unknown }) => children,
}))

jest.mock('../../../../lib/portalUrl', () => ({
  resolvePortalRequestOrigin: () => 'https://portal.example.com',
}))

jest.mock('../../../../lib/portalOrgSlug', () => ({
  resolveCurrentOrgPortalSlug: async () => 'acme',
}))

jest.mock('../PortalUsersPageClient', () => ({
  PortalUsersPageClient: () => null,
}))

import CustomerAccountsPage from '../page'

function extractClientProps(element: ReactElement): Record<string, unknown> {
  const pageBody = (element.props as { children: ReactElement }).children
  const client = (pageBody.props as { children: ReactElement }).children
  return client.props as Record<string, unknown>
}

describe('CustomerAccountsPage activeOrganizationId resolution', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockHeaders.mockResolvedValue(new Headers({ host: 'app.example.com' }))
    mockCookies.mockResolvedValue({ get: jest.fn() })
    mockCreateRequestContainer.mockResolvedValue({ resolve: jest.fn() })
  })

  it('passes the selected authorized organization id to PortalUsersPageClient', async () => {
    const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'home-org' }
    const cookieStore = { get: jest.fn() }
    const container = { resolve: jest.fn() }
    mockGetAuthFromCookies.mockResolvedValue(auth)
    mockCookies.mockResolvedValue(cookieStore)
    mockCreateRequestContainer.mockResolvedValue(container)
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue('selected-org')

    const result = await CustomerAccountsPage()

    expect(mockResolveAuthorizedOrganizationIdForRequest).toHaveBeenCalledWith({
      container,
      auth,
      request: { cookies: cookieStore },
    })
    expect(extractClientProps(result)).toMatchObject({
      activeOrganizationId: 'selected-org',
    })
  })

  it('falls back to null when resolveAuthorizedOrganizationIdForRequest rejects', async () => {
    mockGetAuthFromCookies.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'home-org' })
    mockResolveAuthorizedOrganizationIdForRequest.mockRejectedValue(new Error('selection rejected'))

    const result = await CustomerAccountsPage()

    expect(extractClientProps(result)).toMatchObject({
      activeOrganizationId: null,
    })
  })
})
