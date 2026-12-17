import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveDictionaryRouteContext } from '../context'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'em') return { find: jest.fn(async () => []) }
      throw new Error(`[internal] ${name} is not registered`)
    },
  })),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'home-org' })),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (key: string, fallback?: string) => fallback ?? key })),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

const scope = jest.mocked(resolveOrganizationScopeForRequest)

describe('resolveDictionaryRouteContext all-organizations flag', () => {
  it.each([
    ['an unrestricted all-organizations view', { selectedId: null, filterIds: null, allowedIds: null }, true],
    [
      'all organizations narrowed to the organizations where the caller holds the route features',
      { selectedId: null, filterIds: ['home-org'], allowedIds: ['home-org'] },
      true,
    ],
    ['a concrete selection', { selectedId: 'home-org', filterIds: ['home-org'], allowedIds: null }, false],
    [
      'a restricted reader whose requested organization was rejected',
      { selectedId: null, filterIds: ['home-org'], allowedIds: ['home-org'], selectionRejected: true },
      false,
    ],
  ])('reports %s', async (_label, resolved, expected) => {
    scope.mockResolvedValueOnce({ tenantId: 'tenant-1', ...resolved })
    const context = await resolveDictionaryRouteContext(new Request('http://localhost/api/customers/dictionaries/deal_types'))
    expect(context.allOrganizationsSelected).toBe(expected)
    expect(context.organizationId).toBe(resolved.selectedId ?? 'home-org')
  })
})
