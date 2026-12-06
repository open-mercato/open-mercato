/** @jest-environment node */
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { serializeAdvancedFilter, serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { enrichers } from '../../../../data/enrichers'
import { StaffTimeReport, StaffTimeReportProject } from '../../../../data/entities'
import { MANAGE_PROJECTS_FEATURE, resolveProjectAccess } from '../../../../lib/time-tracking/access'
import { RATES_FEATURE } from '../../../../lib/time-tracking/moneyVisibility'
import { omitReportMoneyFilters } from '../../../../lib/timesheets-reports/reportListVisibility'
import { interceptors } from '../../../interceptors'
import { GET } from '../route'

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
  if (entity === StaffTimeReportProject) return [{ reportId }]
  if (entity === StaffTimeReport) {
    return [{ id: reportId, status: 'closed', totalBillableMinutes: 120, totalAmount: '25.00', currencyCode: 'USD' }]
  }
  return []
})
const em = { fork: () => em, find }
const query = jest.fn(async (_entity: string, _options: QueryOptions) => ({ items: [{ ...row }], total: 1 }))
const store = new Map<string, unknown>()
const cache = {
  get: async (key: string) => store.get(key),
  set: async (key: string, value: unknown) => { store.set(key, value) },
}
const services: Record<string, unknown> = {
  em,
  queryEngine: { query },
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
        id: reportId, total_billable_minutes: 120, _staff: { billableMinutes: 120 },
      }],
    })
    expect(body.items[0]).not.toHaveProperty('total_amount')
    expect(body.items[0]).not.toHaveProperty('currency_code')
    expect(body.items[0]._staff).not.toHaveProperty('totalAmount')
    expect(body.items[0]._staff).not.toHaveProperty('currencyCode')
  })

  it.each(['', 'cf_', 'cf:'])('keeps ordinary advanced filters when omitting monetary fields with prefix %j', async (prefix) => {
    const amountField = `${prefix}total_amount`
    const currencyField = `${prefix}currency_code`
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
              { id: 'amount', type: 'rule', field: amountField, operator: 'is_not_empty', value: null },
              { id: 'currency', type: 'rule', field: currencyField, operator: 'is', value: 'USD' },
            ],
          },
        ],
      },
    })
    await list(params)
    expect(query.mock.calls[0]?.[1].filters).toEqual({
      $and: [{ id: { $in: [reportId] } }, { status: { $eq: 'closed' } }],
    })

    grantedFeatures.push(RATES_FEATURE)
    await list(params)
    expect(query.mock.calls[1]?.[1].filters).toMatchObject({
      $and: [
        { id: { $in: [reportId] } },
        { $and: [{ status: { $eq: 'closed' } }, { $or: [
          expect.objectContaining({ [amountField]: expect.anything() }),
          { [currencyField]: { $eq: 'USD' } },
        ] }] },
      ],
    })
  })

  it('uses a fresh list when the same caller loses rates access', async () => {
    grantedFeatures.push(RATES_FEATURE)
    expect((await list()).items[0]).toHaveProperty('total_amount', '25.00')
    await list()
    expect(query).toHaveBeenCalledTimes(1)

    grantedFeatures = [reportsView]
    expect((await list()).items[0]).not.toHaveProperty('total_amount')
    expect(query).toHaveBeenCalledTimes(2)
    expect((await list()).items[0]).not.toHaveProperty('total_amount')
    expect(query).toHaveBeenCalledTimes(2)
  })

  it.each(['', 'cf_', 'cf:'])('keeps nonfinancial legacy conditions when monetary fields use prefix %j', async (prefix) => {
    await list(serializeAdvancedFilter({
      logic: 'and',
      conditions: [
        { id: 'amount', field: `${prefix}total_amount`, operator: 'is_not_empty', value: null },
        { id: 'status', field: 'status', operator: 'is', value: 'closed' },
        { id: 'title', field: 'title', operator: 'is', value: 'Weekly report' },
      ],
    }))
    expect(query.mock.calls[0]?.[1].filters).toEqual({
      $and: [
        { id: { $in: [reportId] } },
        { status: { $eq: 'closed' }, title: { $eq: 'Weekly report' } },
      ],
    })
  })

  it.each(['totalAmount', 'cf_total_amount', 'cf:currencyCode'])('keeps the %s sort unavailable if the interceptor is absent', async (field) => {
    registerApiInterceptors([])
    const url = new URL('http://localhost/api/staff/timesheets/reports')
    url.searchParams.set('sortField', field)
    expect((await GET(new Request(url))).status).toBe(403)
    expect(query).not.toHaveBeenCalled()

    expect((await list()).items[0]).toMatchObject({ id: reportId })
  })

  it('omits direct money filter aliases and keeps other fields', () => {
    const params = { cf_total_amount: '25', 'cf:currencyCode': 'USD', cf_reference: 'weekly', status: 'closed' }
    omitReportMoneyFilters(params)
    expect(params).toEqual({ cf_reference: 'weekly', status: 'closed' })
  })
})
