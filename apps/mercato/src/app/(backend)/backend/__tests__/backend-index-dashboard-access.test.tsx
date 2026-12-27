import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolvePageMiddlewareRedirect } from '@open-mercato/shared/lib/middleware/page-executor'
import { renderToStaticMarkup } from 'react-dom/server'
import BackendIndex from '../page'

jest.mock('@/bootstrap', () => ({ bootstrap: jest.fn() }))

jest.mock('@/.mercato/generated/backend-middleware.generated', () => ({ backendMiddlewareEntries: [] }), { virtual: true })
jest.mock('next/headers', () => ({ cookies: async () => ({ get: jest.fn() }) }))
jest.mock('next/navigation', () => ({ redirect: (url: string) => { throw new Error(url) } }))
jest.mock('@open-mercato/shared/lib/auth/server-render', () => ({ getStaffAuthForServerRender: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/request-scope', () => ({ runInOwnedRequestScope: (callback: () => unknown) => callback() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({ resolveFeatureCheckContext: jest.fn() }))
jest.mock('@open-mercato/shared/lib/middleware/page-executor', () => ({ resolvePageMiddlewareRedirect: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))
jest.mock('@open-mercato/shared/lib/i18n/server-render', () => ({ resolveSupportedLocalesForServerRender: async () => ['en'] }))
jest.mock('@open-mercato/ui/backend/dashboard', () => ({ DashboardScreen: () => <div data-testid="dashboard-screen" /> }))
jest.mock('@open-mercato/ui/backend/EmptyState', () => ({ EmptyState: ({ description }: { description: string }) => <p>{description}</p> }))

const mockUserHasAllFeatures = jest.fn()
const featureScope = {
  organizationId: 'selected-org',
  allowedOrganizationIds: ['selected-org'],
  scope: { tenantId: 'selected-tenant', selectedId: 'selected-org', filterIds: ['selected-org'], allowedIds: ['selected-org'] },
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(getStaffAuthForServerRender).mockResolvedValue({ sub: 'staff-user', tenantId: 'home-tenant', orgId: 'home-org' })
  jest.mocked(createRequestContainer).mockImplementation(async () => ({
    resolve: () => ({ userHasAllFeatures: mockUserHasAllFeatures }),
  }) as Awaited<ReturnType<typeof createRequestContainer>>)
  jest.mocked(resolveFeatureCheckContext).mockResolvedValue(featureScope)
  jest.mocked(resolvePageMiddlewareRedirect).mockResolvedValue(null)
})

it('renders the dashboard for the grant in the resolved scope', async () => {
  mockUserHasAllFeatures.mockResolvedValue(true)

  expect(renderToStaticMarkup(await BackendIndex())).toContain('dashboard-screen')
  expect(mockUserHasAllFeatures).toHaveBeenCalledWith('staff-user', ['dashboards.view'], {
    tenantId: 'selected-tenant',
    organizationId: 'selected-org',
  })
})

it('renders the neutral landing state without mounting the dashboard when the grant is missing', async () => {
  mockUserHasAllFeatures.mockResolvedValue(false)

  const page = renderToStaticMarkup(await BackendIndex())
  expect(page).toContain('dashboard.empty.readonly')
  expect(page).not.toContain('dashboard-screen')
})

it('does not check grants for an empty organization scope', async () => {
  jest.mocked(resolveFeatureCheckContext).mockResolvedValue({ ...featureScope, allowedOrganizationIds: [] })

  expect(renderToStaticMarkup(await BackendIndex())).toContain('dashboard.empty.readonly')
  expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
})

it('honors middleware redirects before checking dashboard access', async () => {
  jest.mocked(resolvePageMiddlewareRedirect).mockResolvedValue('/backend/profile/security/mfa')

  await expect(BackendIndex()).rejects.toThrow('/backend/profile/security/mfa')
  expect(resolveFeatureCheckContext).not.toHaveBeenCalled()
})
