/** @jest-environment node */
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { serializeAdvancedFilter, serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { enrichers } from '../../../../data/enrichers'
import { StaffTimeReport } from '../../../../data/entities'
import { MANAGE_PROJECTS_FEATURE, resolveProjectAccess } from '../../../../lib/time-tracking/access'
import { RATES_FEATURE } from '../../../../lib/time-tracking/moneyVisibility'
import { isReportMoneyField } from '../../../../lib/timesheets-reports/reportListVisibility'
import { interceptors } from '../../../interceptors'
import { GET } from '../route'
import { POST as closeReport } from '../[id]/close/route'
import { GET as listTimeEntries } from '../../time-entries/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: userId, tenantId, orgId: organizationId }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => container,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId,
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: [organizationId],
  }),
}))
jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string, run: () => Promise<unknown>) => run(),
}))
jest.mock('../../../../lib/time-tracking/access', () => ({
  ...jest.requireActual('../../../../lib/time-tracking/access'),
  resolveProjectAccess: jest.fn(),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const reportId = '44444444-4444-4444-8444-444444444444'
const projectId = '55555555-5555-4555-8555-555555555555'
const reportsView = 'staff.timesheets.reports.view'
const row = {
  id: reportId,
  organization_id: organizationId,
  tenant_id: tenantId,
  title: 'Weekly report',
  status: 'closed',
  total_billable_minutes: 120,
  total_amount: '25.00',
  currency_code: 'USD',
}

let grantedFeatures: string[]
let ratesLookupFails: boolean
const userHasAllFeatures = jest.fn(async (_userId: string, required: string[]) => {
  if (ratesLookupFails && required.includes(RATES_FEATURE)) throw new Error('[internal] rates lookup failed')
  return authorizeFeatures(required, { grantedFeatures })
})
const find = jest.fn(async (entity: unknown) => {
  if (entity === StaffTimeReport) {
    return [{ id: reportId, status: 'closed', totalBillableMinutes: 120, totalAmount: '25.00', currencyCode: 'USD' }]
  }
  return []
})
const scopedReportsQuery = jest.fn(async (_query: CompiledQuery) => ({ rows: [{ report_id: reportId }] }))
const db = new Kysely<unknown>({ dialect: {
  createAdapter: () => new PostgresAdapter(),
  createDriver: () => new DummyDriver(),
  createQueryCompiler: () => new PostgresQueryCompiler(),
  createIntrospector: (instance: Kysely<unknown>) => new PostgresIntrospector(instance),
} })
const dbExecutor = db.getExecutor() as unknown as { executeQuery: typeof scopedReportsQuery }
dbExecutor.executeQuery = scopedReportsQuery
const em = {
  fork: () => em,
  find,
  getKysely: () => db,
  getConnection: () => ({ execute: async () => [{ report_id: reportId, locked_count: 0, export_count: 0 }] }),
}
const query = jest.fn(async (_entity: string, _options: QueryOptions) => ({
  items: [{ ...row, customer_snapshot: JSON.stringify({ name: 'Acme', kind: 'company' }) }],
  total: 1,
}))
const store = new Map<string, unknown>()
const cache = {
  get: jest.fn(async (key: string) => store.get(key)),
  set: async (key: string, value: unknown) => { store.set(key, value) },
}
const closeReportCommand = jest.fn(async () => ({ result: {
  reportId, totalAmount: 25, lockedEntryCount: 1, totalBillableMinutes: 120, totalNonbillableMinutes: 0,
} }))
const services: Record<string, unknown> = {
  em,
  queryEngine: { query },
  commandBus: { execute: closeReportCommand },
  cache,
  rbacService: { userHasAllFeatures, getGrantedFeatures: async () => grantedFeatures },
}
const container = { resolve: (name: string) => services[name] }

async function list(params: Record<string, string> = {}) {
  const url = new URL('http://localhost/api/staff/timesheets/reports')
  url.search = new URLSearchParams(params).toString()
  const response = await GET(new Request(url))
  expect(response.status).toBe(200)
  return response.json()
}

describe('time report list money visibility', () => {
  const previousCacheFlag = process.env.ENABLE_CRUD_API_CACHE

  beforeEach(() => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    store.clear()
    jest.clearAllMocks()
    grantedFeatures = [reportsView]
    ratesLookupFails = false
    jest.mocked(resolveProjectAccess).mockImplementation(async ({ canManageAll }) => ({
      canManageAll: Boolean(canManageAll),
      projectIds: [projectId],
      staffMemberId: null,
    }))
    registerApiInterceptors([{ moduleId: 'staff', interceptors }])
    registerResponseEnrichers([{ moduleId: 'staff', enrichers }])
  })

  afterAll(() => {
    if (previousCacheFlag === undefined) delete process.env.ENABLE_CRUD_API_CACHE
    else process.env.ENABLE_CRUD_API_CACHE = previousCacheFlag
    registerApiInterceptors([])
    registerResponseEnrichers([])
  })

  it.each([RATES_FEATURE, 'staff.timesheets.*', 'staff.*', '*'])('keeps amounts and ordering for a %s grant', async (grant) => {
    grantedFeatures = [reportsView, grant]
    const body = await list({ sortField: 'totalAmount', sortDir: 'asc' })
    expect(query.mock.calls[0]?.[1]).toMatchObject({
      fields: expect.arrayContaining(['total_amount', 'currency_code']),
      sort: [{ field: 'total_amount', dir: 'asc' }, { field: 'id', dir: 'asc' }],
    })
    expect(body.items[0]).toMatchObject({
      ...row,
      customer_snapshot: { name: 'Acme', kind: 'company' },
      _staff: { totalAmount: 25, currencyCode: 'USD', billableMinutes: 120 },
    })
    expect(userHasAllFeatures).toHaveBeenCalledWith(userId, [RATES_FEATURE], { tenantId, organizationId })
  })

  it.each([
    ['report viewer', false, false],
    ['project manager without rates', true, false],
    ['report viewer with unavailable rates lookup', false, true],
  ])('keeps reports and time totals visible to a %s', async (_label, canManageAll, lookupFails) => {
    if (canManageAll) grantedFeatures.push(MANAGE_PROJECTS_FEATURE)
    ratesLookupFails = lookupFails
    const body = await list({ sort: 'totalAmount', order: 'asc', status: 'closed' })
    const options = query.mock.calls[0]?.[1]
    expect(options).toMatchObject({
      tenantId,
      organizationId,
      filters: { status: 'closed', ...(canManageAll ? {} : { id: { $in: [reportId] } }) },
      sort: [{ field: 'created_at', dir: 'desc' }, { field: 'id', dir: 'asc' }],
    })
    expect(options?.fields).not.toContain('total_amount')
    expect(options?.fields).not.toContain('currency_code')
    expect(body).toMatchObject({
      total: 1,
      items: [{
        id: reportId, customer_snapshot: { name: 'Acme', kind: 'company' }, total_billable_minutes: 120, _staff: { billableMinutes: 120 },
      }],
    })
    expect(body.items[0]).not.toHaveProperty('total_amount')
    expect(body.items[0]).not.toHaveProperty('currency_code')
    expect(body.items[0]._staff).not.toHaveProperty('totalAmount')
    expect(body.items[0]._staff).not.toHaveProperty('currencyCode')
  })

  it('keeps ordinary advanced filters when omitting monetary report filters', async () => {
    const params = serializeTree({
      root: {
        id: 'root',
        type: 'group',
        combinator: 'and',
        children: [
          { id: 'status', type: 'rule', field: 'status', operator: 'is', value: 'closed' },
          {
            id: 'money',
            type: 'group',
            combinator: 'or',
            children: [
              { id: 'amount', type: 'rule', field: 'total_amount', operator: 'is_not_empty', value: null },
              { id: 'currency', type: 'rule', field: 'currency_code', operator: 'is', value: 'USD' },
            ],
          },
        ],
      },
    })
    await list(params)
    expect(query.mock.calls[0]?.[1].filters).toEqual({
      $and: [{ tenant_id: tenantId, organization_id: organizationId, id: { $in: [reportId] } }, { status: { $eq: 'closed' } }],
    })

    grantedFeatures.push(RATES_FEATURE)
    await list(params)
    expect(query.mock.calls[1]?.[1].filters).toMatchObject({
      $and: [
        { tenant_id: tenantId, organization_id: organizationId, id: { $in: [reportId] } },
        { $and: [{ status: { $eq: 'closed' } }, { $or: [
          expect.objectContaining({ total_amount: expect.anything() }),
          { currency_code: { $eq: 'USD' } },
        ] }] },
      ],
    })
  })

  it('uses a fresh list when the same caller loses rates access', async () => {
    grantedFeatures.push(MANAGE_PROJECTS_FEATURE, RATES_FEATURE)
    expect((await list()).items[0]).toHaveProperty('total_amount', '25.00')
    await list()
    expect(query).toHaveBeenCalledTimes(1)

    grantedFeatures = [reportsView, MANAGE_PROJECTS_FEATURE]
    expect((await list()).items[0]).not.toHaveProperty('total_amount')
    expect(query).toHaveBeenCalledTimes(2)
    expect((await list()).items[0]).not.toHaveProperty('total_amount')
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('keeps nonfinancial conditions in the legacy advanced-filter format', async () => {
    await list(serializeAdvancedFilter({
      logic: 'and',
      conditions: [
        { id: 'amount', field: 'total_amount', operator: 'is_not_empty', value: null },
        { id: 'status', field: 'status', operator: 'is', value: 'closed' },
        { id: 'title', field: 'title', operator: 'is', value: 'Weekly report' },
      ],
    }))
    expect(query.mock.calls[0]?.[1].filters).toEqual({
      $and: [
        { tenant_id: tenantId, organization_id: organizationId, id: { $in: [reportId] } },
        { status: { $eq: 'closed' }, title: { $eq: 'Weekly report' } },
      ],
    })
  })

  it('uses a fresh grouped all-project selector for membership-scoped report lists', async () => {
    await list()
    await list()
    expect(query).toHaveBeenCalledTimes(2)
    expect(scopedReportsQuery).toHaveBeenCalledTimes(2)
    const statement = scopedReportsQuery.mock.calls[0]?.[0]
    expect(statement?.sql).toContain('group by "links"."report_id" having bool_and(links.time_project_id = ANY(')
    expect(statement?.parameters).toEqual([tenantId, organizationId, `{${projectId}}`])
  })

  it('preserves valid pagination for large authorized report portfolios', async () => {
    const rows = Array.from({ length: 10_001 }, (_, index) => ({
      report_id: `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
    }))
    scopedReportsQuery.mockResolvedValueOnce({ rows })
    await list({ page: '2', pageSize: '50' })
    expect(query).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      page: { page: 2, pageSize: 50 },
      filters: expect.objectContaining({ id: { $in: rows.map(({ report_id }) => report_id) } }),
    }))
  })

  it('refuses a rate predicate before looking up a previously cached time-entry list', async () => {
    grantedFeatures = [MANAGE_PROJECTS_FEATURE, 'staff.timesheets.manage_all', 'staff.timesheets.view', RATES_FEATURE]
    const url = new URL('http://localhost/api/staff/timesheets/time-entries')
    url.search = new URLSearchParams(serializeAdvancedFilter({
      logic: 'and', conditions: [{ id: 'rate', field: 'rate_currency_code', operator: 'is', value: 'USD' }],
    })).toString()
    expect((await listTimeEntries(new Request(url))).status).toBe(200)
    expect((await listTimeEntries(new Request(url))).status).toBe(200)
    expect(query).toHaveBeenCalledTimes(1)

    grantedFeatures = grantedFeatures.filter((feature) => feature !== RATES_FEATURE)
    cache.get.mockClear()
    const denied = await listTimeEntries(new Request(url))
    expect(denied.status).toBe(403)
    expect(cache.get).not.toHaveBeenCalled()
    expect(query).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('returns a close response approved for the caller’s rates permission (%s)', async (canSeeRates) => {
    grantedFeatures = ['staff.timesheets.lock', ...(canSeeRates ? [RATES_FEATURE] : [])]
    const response = await closeReport(new Request(`http://localhost/api/staff/timesheets/reports/${reportId}/close`, {
      method: 'POST',
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      totalAmount: canSeeRates ? 25 : null,
      totalBillableMinutes: 120,
      status: 'closed',
    })
  })

  it.each(['totalAmount', 'cf_total_amount', 'cf:currencyCode'])('keeps the %s sort unavailable if the sort interceptor is absent', async (field) => {
    registerApiInterceptors([])
    const url = new URL('http://localhost/api/staff/timesheets/reports')
    url.searchParams.set('sortField', field)
    expect((await GET(new Request(url))).status).toBe(403)
    expect(query).not.toHaveBeenCalled()

    expect((await list()).items[0]).toMatchObject({ id: reportId })
  })

  it.each(['cf_total_amount', 'cf:total_amount', 'cf_currency_code', 'cf:currencyCode'])('drops the %s custom-field alias from advanced filters', async (field) => {
    await list({
      'filter[conditions][0][field]': field,
      'filter[conditions][0][op]': 'is',
      'filter[conditions][0][value]': '25',
    })
    const filters = query.mock.calls[0]?.[1]?.filters
    expect(JSON.stringify(filters)).not.toMatch(/total_amount|currency_code|currencyCode|totalAmount/u)
    expect(filters).toEqual({ tenant_id: tenantId, organization_id: organizationId, id: { $in: [reportId] } })
  })

  it('refuses the legacy cf_ money filter parameter without querying', async () => {
    const url = new URL('http://localhost/api/staff/timesheets/reports')
    url.searchParams.set('cf_total_amount', '25')
    const response = await GET(new Request(url))
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'CRUD_FILTER_FIELD_UNAVAILABLE' })
    expect(query).not.toHaveBeenCalled()
  })

  it.each(['total_amount', 'cf_total_amount', 'cf:currencyCode', 'l10n:de:cf_total_amount'])('classifies %s as a report money field', (field) => {
    expect(isReportMoneyField(field)).toBe(true)
  })

  it.each(['status', 'cf_reference', 'cf:title'])('does not classify %s as a report money field', (field) => {
    expect(isReportMoneyField(field)).toBe(false)
  })
})
