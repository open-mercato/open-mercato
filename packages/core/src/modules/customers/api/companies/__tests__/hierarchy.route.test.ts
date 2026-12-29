import { IsolationLevel } from '@mikro-orm/core'
import { CustomerEntity } from '../../../data/entities'
import * as tenantScopes from '../../../lib/detailTenantScope'
import * as readAccess from '../../../lib/detailReadAccess'
import { GET, metadata, openApi } from '../[id]/hierarchy/route'

const mockResolveScope = jest.fn()
const mockFindOne = jest.fn()
const mockFindMany = jest.fn()
const mockTx = { execute: jest.fn() }
const mockTransactional = jest.fn((read: (tx: typeof mockTx) => Promise<Response>) => read(mockTx))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({ transactional: mockTransactional }) }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveScope(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
  findWithDecryption: (...args: unknown[]) => mockFindMany(...args),
}))
type HierarchyReadGuardStub = {
  isActive: boolean
  canRead: () => Promise<boolean>
  filterRows: <T>(entityId: string, rows: T[], getId: (row: T) => unknown) => Promise<T[]>
}
let mockReadGuard: HierarchyReadGuardStub | null = null
jest.mock('@open-mercato/shared/lib/access/route', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/access/route')
  return {
    ...actual,
    resolveRouteRecordReadGuard: (...args: unknown[]) => mockReadGuard ?? actual.resolveRouteRecordReadGuard(...args),
  }
})
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const tenantId = 'ce280176-23c9-4c60-8aa3-008331208978'
const organizationId = '0f4a97b3-0382-4646-a8b4-a09794bb6c5b'
const companyId = 'e0659e26-eb6d-4f76-8738-01d0f75a2903'
const parentId = '971e20cb-766c-4a2c-81cd-2037dd714ed3'
const rootId = 'c4415136-0827-4a49-ad05-095f0fa301b6'
const auth = { sub: 'user', tenantId, orgId: 'home-organization' }
let currentAuth: typeof auth | { sub: string; tenantId: null; orgId: string } | null = auth
const allScope = { selectedId: null, filterIds: null, allowedIds: null, tenantId }
const targetScope = { tenantId, organizationId }
const updatedAt = new Date('2026-05-02T00:00:00.000Z')

function company(id: string) {
  return {
    id, ...targetScope, displayName: `Company ${id}`, isActive: id !== parentId, updatedAt,
    companyProfile: { id: 'profile-id' },
  }
}

function ref(id: string) {
  return { id, displayName: `Company ${id}`, isActive: id !== parentId, updatedAt: updatedAt.toISOString() }
}

function request(query = '', id = companyId) {
  return GET(new Request(`http://localhost/api/customers/companies/${id}/hierarchy${query}`), { params: { id }, auth: currentAuth } as Parameters<typeof GET>[1])
}

function mockTree(ancestorRows: { id: string }[], children: string[], total: number) {
  mockTx.execute
    .mockResolvedValueOnce(ancestorRows)
    .mockResolvedValueOnce(children.map((id) => ({ id })))
    .mockResolvedValueOnce([{ total: String(total) }])
  mockFindMany.mockImplementation(async (_tx, _entity, where: { id: { $in: string[] } }) =>
    [...where.id.$in].reverse().map(company),
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockReadGuard = null
  currentAuth = auth
  mockResolveScope.mockResolvedValue(allScope)
  mockFindOne.mockResolvedValue(company(companyId))
})

afterEach(() => jest.restoreAllMocks())

it.each([1, 100])('uses a single scoped snapshot and two hydration batches at page size %i', async (pageSize) => {
  const tenantCheck = jest.spyOn(tenantScopes, 'resolveCustomerDetailTenantScope')
  const readCheck = jest.spyOn(readAccess, 'denyCustomerDetailReadAsNotFound')
  const children = Array.from({ length: pageSize }, (_, index) =>
    `3e73d47c-d327-4179-b891-${String(index).padStart(12, '0')}`,
  )
  mockTree([
    { id: companyId }, { id: parentId }, { id: rootId },
  ], children, pageSize * 2)

  const response = await request(`?page=2&pageSize=${pageSize}`, companyId.toUpperCase())
  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body).toEqual({
    company: ref(companyId), parent: ref(parentId), ancestors: [ref(rootId), ref(parentId)],
    children: children.map(ref), page: 2, pageSize, total: pageSize * 2,
  })
  expect(openApi.methods.GET?.responses?.[0].schema?.parse(body)).toEqual(body)
  expect(mockTransactional).toHaveBeenCalledTimes(1)
  expect(mockTransactional).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: IsolationLevel.REPEATABLE_READ, readOnly: true })
  expect(tenantCheck).toHaveBeenCalledWith(companyId, 'company', auth)
  expect(mockFindOne).toHaveBeenCalledTimes(1)
  expect(mockFindOne).toHaveBeenCalledWith(mockTx, CustomerEntity, { id: companyId, tenantId, kind: 'company', deletedAt: null },
    { fields: ['id', 'tenantId', 'organizationId'] }, { tenantId, organizationId: auth.orgId })
  expect(readCheck).toHaveBeenCalledWith({ scope: allScope, auth, organizationId }, 'Company not found')
  const order = [mockResolveScope, tenantCheck, mockFindOne, readCheck, mockTx.execute, mockFindMany]
    .map((call) => call.mock.invocationCallOrder[0])
  expect(order).toEqual([...order].sort((first, second) => first - second))
  expect(mockTx.execute).toHaveBeenCalledTimes(3)
  for (const [, bindings] of mockTx.execute.mock.calls) {
    expect(bindings.slice(0, 3)).toEqual([tenantId, organizationId, companyId])
  }
  expect(mockTx.execute.mock.calls[1][1].slice(-2)).toEqual([pageSize, pageSize])
  expect(mockFindMany).toHaveBeenCalledTimes(2)
  for (const [index, ids] of [[companyId, rootId, parentId], children].entries()) {
    expect(mockFindMany).toHaveBeenNthCalledWith(index + 1, mockTx, CustomerEntity, {
      ...targetScope, kind: 'company', deletedAt: null, id: { $in: ids },
    }, expect.anything(), targetScope)
  }
})

it('returns a root company with no ancestors', async () => {
  mockTree([{ id: companyId }], [], 0)
  expect(await (await request()).json()).toEqual({
    company: ref(companyId), parent: null, ancestors: [], children: [], page: 1, pageSize: 20, total: 0,
  })
  expect(mockFindMany).toHaveBeenCalledTimes(1)
})

it('reports no parent when record access hides the direct parent but keeps the grandparent', async () => {
  mockReadGuard = {
    isActive: true,
    canRead: async () => true,
    filterRows: async (_entityId, rows, getId) => rows.filter((row) => getId(row) !== parentId),
  }
  mockTree([{ id: companyId }, { id: parentId }, { id: rootId }], [], 0)
  expect(await (await request()).json()).toEqual({
    company: ref(companyId), parent: null, ancestors: [ref(rootId)], children: [], page: 1, pageSize: 20, total: 0,
  })
})

it('gives unreadable and missing companies identical responses without reading the graph', async () => {
  mockResolveScope.mockResolvedValue({ ...allScope, allowedIds: [auth.orgId], filterIds: [auth.orgId] })
  const forbidden = await request()
  mockFindOne.mockResolvedValueOnce(null)
  const missing = await request()
  for (const response of [forbidden, missing]) {
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Company not found' })
  }
  expect(mockTx.execute).not.toHaveBeenCalled()
  expect(mockFindMany).not.toHaveBeenCalled()
})

it('denies absent tenant and explicitly empty organization scope before reading a target', async () => {
  currentAuth = { ...auth, tenantId: null }
  expect((await request()).status).toBe(404)
  currentAuth = auth
  mockResolveScope.mockResolvedValueOnce({ ...allScope, allowedIds: [], filterIds: [] })
  expect((await request()).status).toBe(404)
  expect(mockFindOne).not.toHaveBeenCalled()
})

it.each(['page=0', 'page=1.5', 'page=nan', 'page=1000001', 'pageSize=0', 'pageSize=1.5', 'pageSize=101'])(
  'rejects invalid pagination %s with Zod issues', async (query) => {
    const response = await request(`?${query}`)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ details: [{ path: [query.split('=')[0]] }] })
    expect(mockTransactional).not.toHaveBeenCalled()
  },
)

it('requires the company view grant and matches the detail route for invalid IDs', async () => {
  expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['customers.companies.view'] })
  const response = await request('', 'invalid')
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: 'Invalid company id' })
  currentAuth = null
  expect((await request()).status).toBe(401)
  expect(mockTransactional).not.toHaveBeenCalled()
})
