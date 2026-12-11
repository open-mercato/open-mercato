import type { AwilixContainer } from 'awilix'
import type { BackendRouteManifestEntry } from '@open-mercato/shared/modules/registry'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolvePageOrganization, UNADJUSTED_PAGE_ORGANIZATION } from '../lib/pageOrganization'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({ resolveFeatureCheckContext: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/data/entities', () => ({ Organization: class Organization {} }))

const findMock = findWithDecryption as jest.Mock
const contextMock = resolveFeatureCheckContext as jest.Mock

const TENANT = '00000000-0000-4000-8000-000000000001'
const NORTH = '00000000-0000-4000-8000-0000000000a1'
const SOUTH = '00000000-0000-4000-8000-0000000000b2'

const routes = [
  { pattern: '/backend/transport/tours', requireFeatures: ['transport.tours.view'], titleKey: 'transport.tours.title', title: 'Tours', moduleId: 'transport', load: async () => () => null },
  { pattern: '/backend/open', moduleId: 'open', load: async () => () => null },
] as unknown as BackendRouteManifestEntry[]

const container = { resolve: () => ({ fork: () => ({}) }) } as unknown as AwilixContainer
const auth = { sub: 'user-1', tenantId: TENANT, orgId: NORTH } as never
const translate = (key: string, fallback?: string) => (key === 'transport.tours.title' ? 'Transport' : fallback ?? key)

function resolve(pathname: string, cookieOrganizationId: string | null = NORTH) {
  return resolvePageOrganization({ container, auth, pathname, cookieOrganizationId, translate, routes })
}

describe('resolvePageOrganization', () => {
  beforeEach(() => {
    findMock.mockReset()
    contextMock.mockReset()
    findMock.mockResolvedValue([{ id: NORTH, name: 'North Retail' }, { id: SOUTH, name: 'South Retail' }])
  })

  test('pages without required features are never adjusted', async () => {
    expect(await resolve('/backend/open')).toEqual(UNADJUSTED_PAGE_ORGANIZATION)
    expect(await resolve('/backend/unknown')).toEqual(UNADJUSTED_PAGE_ORGANIZATION)
    expect(contextMock).not.toHaveBeenCalled()
  })

  test('without access scope configuration the page is not adjusted', async () => {
    contextMock.mockResolvedValue({ organizationId: NORTH, scope: { tenantId: TENANT }, allowedOrganizationIds: null })
    expect(await resolve('/backend/transport/tours')).toEqual(UNADJUSTED_PAGE_ORGANIZATION)
    expect(contextMock).toHaveBeenCalledWith(expect.objectContaining({
      selectedId: NORTH,
      requiredFeatures: ['transport.tours.view'],
      method: 'GET',
    }))
    expect(findMock).not.toHaveBeenCalled()
  })

  test('an adjusted page reports the effective and preferred organizations', async () => {
    contextMock.mockResolvedValue({ organizationId: SOUTH, scope: { tenantId: TENANT }, allowedOrganizationIds: [SOUTH], adjusted: true })
    expect(await resolve('/backend/transport/tours')).toEqual({
      adjusted: true,
      effectiveOrganizationId: SOUTH,
      effectiveOrganizationName: 'South Retail',
      preferredOrganizationId: NORTH,
      preferredOrganizationName: 'North Retail',
      areaLabel: 'Transport',
      requiredFeatures: ['transport.tours.view'],
    })
    expect(findMock.mock.calls[0][2]).toEqual(expect.objectContaining({ tenant: TENANT, deletedAt: null }))
  })

  test('the all-organizations preference is labelled and outside-scope pages are not adjusted', async () => {
    contextMock.mockResolvedValueOnce({ organizationId: SOUTH, scope: { tenantId: TENANT }, allowedOrganizationIds: [SOUTH], adjusted: true })
    const all = await resolve('/backend/transport/tours', '__all__')
    expect(all.preferredOrganizationName).toBe('All organizations')
    contextMock.mockResolvedValueOnce({ organizationId: SOUTH, scope: { tenantId: TENANT }, allowedOrganizationIds: [SOUTH], adjusted: true, outsideScope: true })
    expect(await resolve('/backend/transport/tours')).toEqual(UNADJUSTED_PAGE_ORGANIZATION)
  })
})
