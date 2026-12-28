import type { EntityManager } from '@mikro-orm/postgresql'
import { User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveOrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { GET as getNewOrders } from '../new-orders/route'
import { GET as getNewQuotes } from '../new-quotes/route'

const mockResolveWidgetScope = jest.fn()
const mockFindAndCount = jest.fn()

jest.mock('@open-mercato/core/modules/dashboards/lib/widgetScope', () => ({
  resolveWidgetScope: (...args: unknown[]) => mockResolveWidgetScope(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findAndCountWithDecryption: (...args: unknown[]) => mockFindAndCount(...args),
}))
jest.mock('@open-mercato/ui/backend/date-range', () => ({
  resolveDateRange: () => ({ start: new Date('2026-01-01'), end: new Date('2027-01-01') }),
}))

const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const PARENT_ID = '11111111-1111-4111-8111-111111111111'
const CHILD_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const PARENT_DOCUMENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CHILD_DOCUMENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ROUTES = [
  { name: 'new-orders', documentFeature: 'sales.orders.view', numberField: 'orderNumber', handler: getNewOrders },
  { name: 'new-quotes', documentFeature: 'sales.quotes.view', numberField: 'quoteNumber', handler: getNewQuotes },
]

type DocumentScope = { organizationId?: string | { $in: string[] } }

async function prepareScope(
  route: typeof ROUTES[number],
  grants: string[] | null = [PARENT_ID],
  resolvedIds?: string[] | null,
  cache?: { get: jest.Mock; set: jest.Mock },
) {
  const features = ['dashboards.view', `sales.widgets.${route.name}`, route.documentFeature]
  const user = { id: USER_ID, tenantId: TENANT_ID, organizationId: PARENT_ID }
  const direct = { user, tenantId: TENANT_ID, featuresJson: features, organizationsJson: grants, isSuperAdmin: false }
  const find = jest.fn(async (entity: unknown, where: { id?: { $in: string[] } }) => {
    if (entity === User) return [user]
    if (entity === UserAcl) return [direct]
    if (entity === UserRole) return []
    if (entity === Organization) {
      return [
        { id: PARENT_ID, ancestorIds: [], descendantIds: [CHILD_ID] },
        { id: CHILD_ID, ancestorIds: [PARENT_ID], descendantIds: [] },
      ].filter((row) => where.id?.$in.includes(row.id))
    }
    return []
  })
  const findOne = jest.fn(async (entity: unknown, where: { id?: { $in: string[] } }) => (await find(entity, where))[0] ?? null)
  const em = { find, findOne, fork: () => em } as unknown as EntityManager
  const rbac = new RbacService(em)
  const auth = { sub: USER_ID, tenantId: TENANT_ID, orgId: PARENT_ID }
  const scope = await resolveOrganizationScope({ em, rbac, auth, selectedId: PARENT_ID })
  expect(scope.filterIds).toEqual([PARENT_ID, CHILD_ID])
  expect(await rbac.userHasAllFeatures(USER_ID, features, { tenantId: TENANT_ID, organizationId: PARENT_ID })).toBe(true)
  expect(await rbac.userHasAllFeatures(USER_ID, features, { tenantId: TENANT_ID, organizationId: CHILD_ID })).toBe(grants === null || grants.includes(CHILD_ID))
  mockResolveWidgetScope.mockResolvedValue({
    em, tenantId: TENANT_ID, auth,
    organizationIds: resolvedIds === undefined ? scope.filterIds : resolvedIds,
    container: {
      resolve: (key: string) => {
        if (key === 'rbacService') return rbac
        if (key === 'cache' && cache) return cache
        throw new Error('Unregistered service')
      },
    },
  })
  const documents = [
    { id: PARENT_DOCUMENT_ID, organizationId: PARENT_ID, [route.numberField]: 'PARENT-READABLE', grandTotalGrossAmount: '11.00', createdAt: new Date('2026-02-01') },
    { id: CHILD_DOCUMENT_ID, organizationId: CHILD_ID, [route.numberField]: 'CHILD-CONFIDENTIAL', grandTotalGrossAmount: '987.65', createdAt: new Date('2026-02-01') },
  ]
  mockFindAndCount.mockImplementation(async (_em: unknown, _entity: unknown, where: DocumentScope) => {
    const orgs = typeof where.organizationId === 'string' ? [where.organizationId] : where.organizationId?.$in
    const rows = documents.filter((row) => orgs === undefined || orgs.includes(row.organizationId))
    return [rows, rows.length]
  })
}

function request(name: string, organizationId?: string) {
  return new Request(`http://localhost/api/sales/dashboard/widgets/${name}${organizationId ? `?organizationId=${organizationId}` : ''}`)
}

describe.each(ROUTES)('$name canonical descendant authorization', (route) => {
  beforeEach(() => jest.clearAllMocks())

  it('keeps a readable parent and excludes its canonically denied child and total', async () => {
    await prepareScope(route)
    const response = await route.handler(request(route.name, PARENT_ID))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.total).toBe(1)
    expect(body.items).toEqual([expect.objectContaining({ id: PARENT_DOCUMENT_ID, grossAmount: '11.00' })])
    expect(JSON.stringify(body)).not.toMatch(/CHILD-CONFIDENTIAL|987\.65|bbbbbbbb/)
    expect(mockFindAndCount.mock.calls[0][2]).toMatchObject({ tenantId: TENANT_ID, deletedAt: null, organizationId: PARENT_ID })
    expect(mockFindAndCount.mock.calls[0][4]).toEqual({ tenantId: TENANT_ID, organizationId: PARENT_ID })
  })

  it('rejects an explicitly selected denied child before document reads', async () => {
    await prepareScope(route)
    expect((await route.handler(request(route.name, CHILD_ID))).status).toBe(403)
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('rejects a resolved denied singleton before document reads', async () => {
    await prepareScope(route, [PARENT_ID], [CHILD_ID])
    expect((await route.handler(request(route.name))).status).toBe(403)
    expect(mockFindAndCount).not.toHaveBeenCalled()
  })

  it('retains both documents when both organizations grant access', async () => {
    await prepareScope(route, [PARENT_ID, CHILD_ID])
    const response = await route.handler(request(route.name, PARENT_ID))
    expect(response.status).toBe(200)
    expect((await response.json()).total).toBe(2)
    expect(mockFindAndCount.mock.calls[0][2].organizationId).toEqual({ $in: [PARENT_ID, CHILD_ID] })
  })

  it('narrows an all-organizations request with canonical direct grants', async () => {
    await prepareScope(route)
    const response = await route.handler(request(route.name))
    expect(response.status).toBe(200)
    expect((await response.json()).items.map((item: { id: string }) => item.id)).toEqual([PARENT_DOCUMENT_ID])
  })

  it('keeps an explicitly empty resolved scope empty', async () => {
    await prepareScope(route, [PARENT_ID], [])
    const response = await route.handler(request(route.name, PARENT_ID))
    expect(response.status).toBe(200)
    expect((await response.json()).items).toEqual([])
    expect(mockFindAndCount.mock.calls[0][2].organizationId).toEqual({ $in: [] })
  })

  it('preserves an authorized null global scope', async () => {
    await prepareScope(route, null, null)
    const response = await route.handler(request(route.name))
    expect(response.status).toBe(200)
    expect((await response.json()).total).toBe(2)
    expect(mockFindAndCount.mock.calls[0][2]).not.toHaveProperty('organizationId')
  })

  it('cannot reuse a broader cached result after the child grant is removed', async () => {
    const stored = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (key: string) => stored.get(key)),
      set: jest.fn(async (key: string, value: unknown) => { stored.set(key, value) }),
    }
    await prepareScope(route, [PARENT_ID, CHILD_ID], undefined, cache)
    const broadResponse = await route.handler(request(route.name, PARENT_ID))
    expect((await broadResponse.json()).total).toBe(2)
    await prepareScope(route, [PARENT_ID], undefined, cache)
    const narrowedResponse = await route.handler(request(route.name, PARENT_ID))
    expect((await narrowedResponse.json()).items.map((item: { id: string }) => item.id)).toEqual([PARENT_DOCUMENT_ID])
    expect(cache.get.mock.calls[0][0]).not.toBe(cache.get.mock.calls[1][0])
    expect(mockFindAndCount).toHaveBeenCalledTimes(2)
  })
})
