/** @jest-environment node */

import { describe, it, expect, jest, beforeEach } from '@jest/globals'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

type Row = Record<string, unknown>
type Scope = { tenantId?: string | null; organizationIds?: string[] }

const routeState: { auth: unknown; filterIds: string[] | null; scopeCalls: unknown[] } = { auth: null, filterIds: null, scopeCalls: [] }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => routeState.auth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => ({ resolve: () => undefined }) }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async (input: { tenantId?: string | null }) => {
    routeState.scopeCalls.push(input.tenantId)
    return { selectedId: null, filterIds: routeState.filterIds, allowedIds: routeState.filterIds, tenantId: input.tenantId ?? null }
  },
}))

const T1 = '10000000-0000-4000-8000-000000000001'
const T2 = '10000000-0000-4000-8000-000000000002'
const ORG_A = '20000000-0000-4000-8000-00000000000a'
const ORG_B = '20000000-0000-4000-8000-00000000000b'
const ORG_X = '20000000-0000-4000-8000-00000000000c'
const U_ANNA = '30000000-0000-4000-8000-000000000001'
const U_BOB = '30000000-0000-4000-8000-000000000002'
const U_ROOT = '30000000-0000-4000-8000-000000000003'
const U_OTHER_TENANT = '30000000-0000-4000-8000-000000000004'
const U_DELETED = '30000000-0000-4000-8000-000000000005'
const TEAM_A = '40000000-0000-4000-8000-000000000001'
const TEAM_B = '40000000-0000-4000-8000-000000000002'
const TEAM_X = '40000000-0000-4000-8000-000000000003'
const ROLE_SALES = '50000000-0000-4000-8000-000000000001'
const ROLE_OTHER = '50000000-0000-4000-8000-000000000002'

const users: Row[] = [
  { id: U_ANNA, tenantId: T1, organizationId: ORG_A, name: 'Anna Nowak', email: 'anna@example.test', deletedAt: null, passwordHash: 'secret' },
  { id: U_BOB, tenantId: T1, organizationId: ORG_B, name: null, email: 'bob@example.test', deletedAt: null },
  { id: U_ROOT, tenantId: T1, organizationId: ORG_A, name: 'Root', email: 'root@example.test', deletedAt: null },
  { id: U_OTHER_TENANT, tenantId: T2, organizationId: ORG_X, name: 'Anna Other', email: 'anna@other.test', deletedAt: null },
  { id: U_DELETED, tenantId: T1, organizationId: ORG_A, name: 'Anna Gone', email: 'gone@example.test', deletedAt: new Date() },
]
const roles: Row[] = [
  { id: ROLE_SALES, tenantId: T1, name: 'Sales', deletedAt: null },
  { id: ROLE_OTHER, tenantId: T2, name: 'Sales elsewhere', deletedAt: null },
]
const teams: Row[] = [
  { id: TEAM_A, tenantId: T1, organizationId: ORG_A, name: 'Alpha' },
  { id: TEAM_B, tenantId: T1, organizationId: ORG_B, name: 'Beta' },
  { id: TEAM_X, tenantId: T2, organizationId: ORG_X, name: 'Alpha elsewhere' },
]
const tokenIndex: Array<{ id: string; tenantId: string; organizationId: string; text: string }> = users
  .filter((user) => user.deletedAt === null)
  .map((user) => ({
    id: String(user.id),
    tenantId: String(user.tenantId),
    organizationId: String(user.organizationId),
    text: `${user.name ?? ''} ${user.email}`.toLowerCase(),
  }))

function likeMatches(value: unknown, pattern: string): boolean {
  const needle = pattern.replace(/^%|%$/g, '').toLowerCase()
  return typeof value === 'string' && value.toLowerCase().includes(needle)
}

function matches(row: Row, filter: unknown): boolean {
  if (!filter || typeof filter !== 'object') return true
  return Object.entries(filter as Record<string, unknown>).every(([key, condition]) => {
    if (key === '$and') return (condition as unknown[]).every((part) => matches(row, part))
    const value = row[key]
    if (condition === null) return value === null || value === undefined
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      const operators = condition as Record<string, unknown>
      if ('$in' in operators) return (operators.$in as unknown[]).includes(value)
      if ('$nin' in operators) return !(operators.$nin as unknown[]).includes(value)
      if ('$ilike' in operators) return likeMatches(value, String(operators.$ilike))
      throw new Error(`unsupported operator ${Object.keys(operators).join(',')}`)
    }
    return value === condition
  })
}

const superAdmins = new Map<string, Set<string>>([[T1, new Set([U_ROOT])]])

const deps = {
  findUsers: jest.fn(async (where: unknown, limit: number) => users.filter((row) => matches(row, where)).slice(0, limit) as never),
  findRoles: jest.fn(async (where: unknown, limit: number) => roles.filter((row) => matches(row, where)).slice(0, limit) as never),
  findTeams: jest.fn(async (query: { tenantId: string; organizationIds: readonly string[] | null; ids: readonly string[] | null; namePattern: string | null; limit: number }) => teams
    .filter((row) => row.tenantId === query.tenantId)
    .filter((row) => !query.organizationIds || query.organizationIds.includes(String(row.organizationId)))
    .filter((row) => !query.ids || query.ids.includes(String(row.id)))
    .filter((row) => !query.namePattern || likeMatches(row.name, query.namePattern))
    .slice(0, query.limit)
    .map((row) => ({ id: String(row.id), name: String(row.name) }))),
  searchUserIds: jest.fn(async (search: string, scope: Scope) => tokenIndex
    .filter((entry) => entry.tenantId === scope.tenantId)
    .filter((entry) => !scope.organizationIds || scope.organizationIds.includes(entry.organizationId))
    .filter((entry) => entry.text.includes(search.toLowerCase()))
    .map((entry) => entry.id)),
  superAdminUserIds: jest.fn(async (tenantId: string) => superAdmins.get(tenantId) ?? new Set<string>()),
}

jest.mock('../services/recordShareGrantees', () => {
  const actual = jest.requireActual<typeof import('../services/recordShareGrantees')>('../services/recordShareGrantees')
  return { ...actual, createGranteeDirectoryDeps: () => deps }
})

import { GET, metadata, openApi } from '../api/record-shares/grantees/route'
import { roleShareLookupSource, teamShareLookupSource, userShareLookupSource } from '../components/recordShareLookups'

async function call(query: string): Promise<{ status: number; body: { items?: Array<Record<string, unknown>>; error?: string } }> {
  const response = await GET(new Request(`http://localhost/api/access_scopes/record-shares/grantees?${query}`))
  return { status: response.status, body: (await response.json()) as { items?: Array<Record<string, unknown>>; error?: string } }
}

function ids(body: { items?: Array<Record<string, unknown>> }): string[] {
  return (body.items ?? []).map((item) => String(item.id))
}

describe('GET /api/access_scopes/record-shares/grantees', () => {
  beforeEach(() => {
    routeState.auth = { sub: U_ANNA, tenantId: T1, orgId: ORG_A }
    routeState.filterIds = null
    routeState.scopeCalls = []
    jest.clearAllMocks()
  })

  it('is guarded by the share feature only and documents the route', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['access_scopes.record_shares.share'] })
    expect(openApi.methods.GET?.responses?.[0]?.status).toBe(200)
  })

  it('requires a tenant and a valid query', async () => {
    routeState.auth = { sub: U_ANNA, tenantId: null }
    expect((await call('kind=user')).status).toBe(400)
    routeState.auth = { sub: U_ANNA, tenantId: T1 }
    expect((await call('kind=company')).status).toBe(400)
    expect((await call('kind=user&ids=not-a-uuid')).status).toBe(400)
    expect((await call('kind=user&pageSize=101')).status).toBe(400)
    const tooMany = Array.from({ length: 101 }, (_, index) => `30000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
    expect((await call(`kind=user&ids=${tooMany.join(',')}`)).status).toBe(400)
  })

  it('lists users of the caller tenant only, never super administrators or deleted users, with minimal fields', async () => {
    const { status, body } = await call('kind=user')
    expect(status).toBe(200)
    expect(ids(body)).toEqual([U_ANNA, U_BOB])
    expect(body.items).toEqual([
      { id: U_ANNA, label: 'Anna Nowak', description: 'anna@example.test' },
      { id: U_BOB, label: 'bob@example.test', description: null },
    ])
    expect(routeState.scopeCalls).toEqual([T1])
  })

  it('limits browsing and search to the organizations the caller reaches', async () => {
    routeState.filterIds = [ORG_A]
    expect(ids((await call('kind=user')).body)).toEqual([U_ANNA])
    expect(ids((await call('kind=user&search=bob')).body)).toEqual([])
    expect(deps.searchUserIds).toHaveBeenLastCalledWith('bob', { tenantId: T1, organizationIds: [ORG_A] })
    expect(ids((await call('kind=team')).body)).toEqual([TEAM_A])
    routeState.filterIds = []
    expect(ids((await call('kind=user')).body)).toEqual([])
    expect(ids((await call('kind=team')).body)).toEqual([])
    expect(ids((await call('kind=role')).body)).toEqual([ROLE_SALES])
  })

  it('searches users through search tokens of the caller tenant', async () => {
    expect(ids((await call('kind=user&search=anna')).body)).toEqual([U_ANNA])
    expect(deps.searchUserIds).toHaveBeenLastCalledWith('anna', { tenantId: T1 })
    expect(ids((await call('kind=user&search=nobody')).body)).toEqual([])
    expect(ids((await call('kind=user&search=root')).body)).toEqual([])
  })

  it('M3: enforces organization scope and superadmin exclusion on ?ids= lookups while allowing internal label bypass', async () => {
    routeState.filterIds = [ORG_A]
    expect(ids((await call(`kind=user&ids=${U_ANNA},${U_BOB},${U_ROOT},${U_OTHER_TENANT}`)).body)).toEqual([U_ANNA])
    expect(ids((await call(`kind=team&ids=${TEAM_A}&ids=${TEAM_B}&ids=${TEAM_X}`)).body)).toEqual([TEAM_A])
    expect(ids((await call(`kind=role&ids=${ROLE_SALES},${ROLE_OTHER}`)).body)).toEqual([ROLE_SALES])
    expect(deps.superAdminUserIds).toHaveBeenCalled()

    // Empty org scope blocks user/team ?ids= lookups too
    routeState.filterIds = []
    expect(ids((await call(`kind=user&ids=${U_ANNA}`)).body)).toEqual([])
    expect(ids((await call(`kind=team&ids=${TEAM_A}`)).body)).toEqual([])
  })

  it('searches teams and roles by name inside the caller tenant', async () => {
    expect((await call('kind=team&search=alp')).body.items).toEqual([{ id: TEAM_A, label: 'Alpha', description: null }])
    expect((await call('kind=role&search=sal')).body.items).toEqual([{ id: ROLE_SALES, label: 'Sales', description: null }])
    expect(ids((await call('kind=role&search=zzz')).body)).toEqual([])
  })
})

const readApiResultOrThrow = jest.fn(async (_url: string) => ({ items: [{ id: U_ANNA, label: 'Anna Nowak', description: 'anna@example.test' }] }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (url: string) => readApiResultOrThrow(url),
}))

describe('share dialog grantee lookups', () => {
  beforeEach(() => readApiResultOrThrow.mockClear())

  it('search every grantee kind through the share-scoped directory', async () => {
    expect(await userShareLookupSource.search('ann')).toEqual([{ value: U_ANNA, label: 'Anna Nowak', description: 'anna@example.test' }])
    await teamShareLookupSource.search('alp')
    await roleShareLookupSource.search('')
    const urls = readApiResultOrThrow.mock.calls.map(([url]) => url)
    expect(urls).toEqual([
      '/api/access_scopes/record-shares/grantees?kind=user&search=ann&pageSize=50',
      '/api/access_scopes/record-shares/grantees?kind=team&search=alp&pageSize=50',
      '/api/access_scopes/record-shares/grantees?kind=role&pageSize=50',
    ])
    expect(urls.some((url) => url.startsWith('/api/auth/') || url.startsWith('/api/staff/'))).toBe(false)
  })

  it('resolve labels by ids, roles included', async () => {
    await roleShareLookupSource.resolve([ROLE_SALES, ROLE_OTHER])
    expect(readApiResultOrThrow.mock.calls[0][0]).toBe(
      `/api/access_scopes/record-shares/grantees?kind=role&ids=${encodeURIComponent(`${ROLE_SALES},${ROLE_OTHER}`)}&pageSize=2`,
    )
  })
})
