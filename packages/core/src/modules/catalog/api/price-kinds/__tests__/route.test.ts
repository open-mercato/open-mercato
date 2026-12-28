import { makeCrudRoute, type CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { metadata } from '../route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({})),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

describe('GET /api/catalog/price-kinds authorization (#8866)', () => {
  const beforeList = jest.mocked(makeCrudRoute).mock.calls[0][0].hooks!.beforeList!
  const loadOrganizationAcls = jest.fn()
  const scope = {
    auth: { sub: 'user-1', tenantId: 'tenant-1' },
    organizationScope: { selectionRejected: false },
    organizationIds: ['org-1'],
    selectedOrganizationId: 'org-1',
    container: { resolve: () => ({ loadOrganizationAcls }) },
  }
  type TestContext = Omit<typeof scope, 'selectedOrganizationId'> & { selectedOrganizationId: string | null }
  const authorize = (context: TestContext = scope) => beforeList({}, context as unknown as CrudCtx)

  beforeEach(() => {
    loadOrganizationAcls.mockReset()
  })

  it('keeps write methods restricted to catalog.settings.manage', () => {
    expect(metadata.GET).toEqual({ requireAuth: true })
    for (const method of ['POST', 'PUT', 'DELETE'] as const) {
      expect(metadata[method]).toEqual({ requireAuth: true, requireFeatures: ['catalog.settings.manage'] })
    }
  })

  it.each([
    'catalog.products.view',
    'catalog.variants.manage',
    'catalog.pricing.manage',
    'catalog.settings.view',
    'catalog.settings.manage',
    'catalog.*',
  ])('allows %s with one scoped ACL lookup', async (feature) => {
    loadOrganizationAcls.mockResolvedValue(new Map([['org-1', { features: [feature], isSuperAdmin: false }]]))
    await expect(authorize()).resolves.toBeUndefined()
    expect(loadOrganizationAcls).toHaveBeenCalledTimes(1)
    expect(loadOrganizationAcls).toHaveBeenCalledWith('user-1', 'tenant-1', ['org-1'])
  })

  it('checks the eligible organizations in one batch for an all-organizations read', async () => {
    loadOrganizationAcls.mockResolvedValue(new Map([
      ['org-1', { features: ['catalog.categories.view'], isSuperAdmin: false }],
      ['org-2', { features: ['catalog.pricing.manage'], isSuperAdmin: false }],
    ]))
    await expect(authorize({ ...scope, selectedOrganizationId: null, organizationIds: ['org-1', 'org-2'] })).resolves.toBeUndefined()
    expect(loadOrganizationAcls).toHaveBeenCalledTimes(1)
    expect(loadOrganizationAcls).toHaveBeenCalledWith('user-1', 'tenant-1', ['org-1', 'org-2'])
  })

  it('denies unrelated grants after one scoped ACL lookup', async () => {
    loadOrganizationAcls.mockResolvedValue(new Map([['org-1', { features: ['catalog.categories.view'], isSuperAdmin: false }]]))
    await expect(authorize()).rejects.toMatchObject({ status: 403 })
    expect(loadOrganizationAcls).toHaveBeenCalledTimes(1)
  })

  it('denies a rejected organization selection without loading ACLs', async () => {
    await expect(authorize({ ...scope, organizationScope: { selectionRejected: true } })).rejects.toMatchObject({ status: 403 })
    expect(loadOrganizationAcls).not.toHaveBeenCalled()
  })

  it('denies an empty scope without loading ACLs', async () => {
    await expect(authorize({ ...scope, organizationIds: [] })).rejects.toMatchObject({ status: 403 })
    expect(loadOrganizationAcls).not.toHaveBeenCalled()
  })
})
