/** @jest-environment node */
import type { ReactElement } from 'react'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockHeaders = jest.fn()
const mockCookies = jest.fn()
const mockGetStaffAuthForServerRender = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockGetRequestScopeContainer = jest.fn()
const mockReportError = jest.fn()
const mockResolveAuthorizedOrganizationIdForRequest = jest.fn()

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

jest.mock('@open-mercato/shared/lib/di/request-scope', () => ({
  getRequestScopeContainer: () => mockGetRequestScopeContainer(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }),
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
    mockGetRequestScopeContainer.mockReturnValue(null)
    mockCreateRequestContainer.mockResolvedValue({ resolve: jest.fn() })
  })

  it('passes the selected authorized organization id to PortalUsersPageClient', async () => {
    const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'home-org' }
    const cookieStore = { get: jest.fn() }
    const container = { resolve: jest.fn() }
    mockGetStaffAuthForServerRender.mockResolvedValue(auth)
    mockCookies.mockResolvedValue(cookieStore)
    mockGetRequestScopeContainer.mockReturnValue(container)
    mockResolveAuthorizedOrganizationIdForRequest.mockResolvedValue('selected-org')

    const result = await CustomerAccountsPage()

    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
    expect(mockResolveAuthorizedOrganizationIdForRequest).toHaveBeenCalledWith({
      container,
      auth,
      request: { cookies: cookieStore },
    })
    expect(extractClientProps(result)).toMatchObject({
      activeOrganizationId: 'selected-org',
    })
  })

  it('falls back to null quietly on expected CrudHttpError rejection', async () => {
    mockGetStaffAuthForServerRender.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'home-org' })
    mockResolveAuthorizedOrganizationIdForRequest.mockRejectedValue(
      new CrudHttpError(422, { error: 'Selection invalid', code: 'organization_selection_invalid' }),
    )

    const result = await CustomerAccountsPage()

    expect(mockReportError).not.toHaveBeenCalled()
    expect(extractClientProps(result)).toMatchObject({
      activeOrganizationId: null,
    })
  })

  it('reports unexpected errors to telemetry and falls back to null', async () => {
    const unexpected = new Error('database unavailable')
    mockGetStaffAuthForServerRender.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'home-org' })
    mockResolveAuthorizedOrganizationIdForRequest.mockRejectedValue(unexpected)

    const result = await CustomerAccountsPage()

    expect(mockReportError).toHaveBeenCalledWith(unexpected, {
      module: 'customer_accounts',
      code: 'customer_accounts.users_page_org_scope_failed',
    })
    expect(extractClientProps(result)).toMatchObject({
      activeOrganizationId: null,
    })
  })
})
