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
<<<<<<< HEAD
=======

  it('does not include sibling allowedIds or home auth.orgId in readableOrganizationIds when another org is selected (#13872)', async () => {
    scope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: 'org-b',
      filterIds: ['org-b'],
      allowedIds: ['home-org', 'org-b'],
    })
    const context = await resolveDictionaryRouteContext(new Request('http://localhost/api/customers/dictionaries/statuses'))
    expect(context.organizationId).toBe('org-b')
    expect(context.readableOrganizationIds).toEqual(['org-b'])
  })

  it('rejects an explicit selectedId override when scope rejects or mismatches it (#13872)', async () => {
    scope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: [],
      allowedIds: ['org-b'],
      selectionRejected: true,
    })
    await expect(
      resolveDictionaryRouteContext(
        new Request('http://localhost/api/customers/dictionaries/statuses?organizationId=org-a'),
        { selectedId: 'org-a' },
      ),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('allows explicit __all__ selectedId without raising 403 (#13872)', async () => {
    scope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: ['org-b'],
      allowedIds: ['org-b'],
    })
    const context = await resolveDictionaryRouteContext(
      new Request('http://localhost/api/customers/dictionaries/statuses'),
      { selectedId: '__all__' },
    )
    expect(context.allOrganizationsSelected).toBe(true)
    expect(context.organizationId).toBeNull()
    expect(context.ctx.selectedOrganizationId).toBeNull()
    expect(context.ctx.organizationIds).toEqual(['org-b'])
    expect(context.readableOrganizationIds).toEqual(['org-b'])
  })

  it('limits dictionary reads to allowed organizations when no home or filter is available', async () => {
    scope.mockResolvedValueOnce({
      tenantId: 'tenant-1', selectedId: null, filterIds: null, allowedIds: ['org-b'],
    })
    const context = await resolveDictionaryRouteContext(new Request('http://localhost/api/customers/dictionaries/statuses'))
    expect(context.organizationId).toBeNull()
    expect(context.ctx.organizationIds).toEqual(['org-b'])
    expect(context.readableOrganizationIds).toEqual(['org-b'])
  })

  it('rejects an explicitly empty filterIds scope with 403 and never widens to all tenant organizations (#13872)', async () => {
    const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
      createRequestContainer: jest.Mock
    }
    const emFind = jest.fn(async () => [
      { id: 'org-a', ancestorIds: [] },
      { id: 'org-b', ancestorIds: [] },
    ])
    createRequestContainer.mockResolvedValueOnce({
      resolve: (name: string) => {
        if (name === 'em') return { find: emFind }
        throw new Error(`[internal] ${name} is not registered`)
      },
    })
    scope.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      selectedId: null,
      filterIds: [],
      allowedIds: ['org-b'],
      selectionRejected: true,
    })
    await expect(
      resolveDictionaryRouteContext(
        new Request('http://localhost/api/customers/dictionaries/statuses'),
      ),
    ).rejects.toMatchObject({ status: 403 })
    expect(emFind).not.toHaveBeenCalled()
  })
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
})
