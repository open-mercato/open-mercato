/** @jest-environment node */
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { serializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { enrichers } from '../../../../data/enrichers'
import { StaffTimeProject } from '../../../../data/entities'
import { MANAGE_PROJECTS_FEATURE, resolveProjectAccess } from '../../../../lib/time-tracking/access'
import { RATES_FEATURE } from '../../../../lib/time-tracking/moneyVisibility'
import { interceptors } from '../../../interceptors'
import { GET, PUT, NO_PROJECT_ACCESS_REASON } from '../route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: currentUserId, tenantId, orgId: currentAuthOrgId }),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => container,
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  ...jest.requireActual('@open-mercato/core/modules/directory/utils/organizationScope'),
  resolveOrganizationScopeForRequest: async () => currentScope,
}))
jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string, run: () => Promise<unknown>) => run(),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: async () => [],
}))
jest.mock('../../../../lib/time-tracking/access', () => ({
  ...jest.requireActual('../../../../lib/time-tracking/access'),
  resolveProjectAccess: jest.fn(),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const secondOrganizationId = '22222222-2222-4222-8222-222222222299'
const userWithRates = '33333333-3333-4333-8333-333333333333'
const userWithoutRates = '33333333-3333-4333-8333-333333333334'
const nonMemberUser = '33333333-3333-4333-8333-333333333335'
const projectId = '55555555-5555-4555-8555-555555555555'
const secondProjectId = '55555555-5555-4555-8555-555555555599'
const foreignProjectId = '66666666-6666-4666-8666-666666666666'
const customerId = '88888888-8888-4888-8888-888888888888'
const projectsView = 'staff.timesheets.projects.view'

let currentAuthOrgId: string | null = organizationId
let currentScope: {
  tenantId: string
  selectedId: string | null
  filterIds: string[] | null
  allowedIds: string[] | null
} = {
  tenantId,
  selectedId: organizationId,
  filterIds: [organizationId],
  allowedIds: [organizationId],
}
let orgGrantedFeatures: Record<string, string[]> | null = null
const mockFindOneWithDecryption = jest.fn(async (..._args: unknown[]): Promise<unknown> => null)

const projectRow = {
  id: projectId,
  organization_id: organizationId,
  tenant_id: tenantId,
  name: 'Secret Rate Project',
  code: 'SRP',
  status: 'active',
  customer_id: customerId,
  hourly_rate: '777.0000',
  currency_code: 'USD',
  billable_by_default: true,
  budget_kind: 'amount',
  budget_value: '4242.0000',
  budget_warn_at_percent: 80,
}

let currentUserId = userWithoutRates
let grantedFeatures: string[] = [projectsView]
let ratesLookupFails = false
let memberProjectIds: string[] = [projectId]

const userHasAllFeatures = jest.fn(async (_userId: string, required: string[], scope?: { organizationId?: string | null }) => {
  if (ratesLookupFails && required.includes(RATES_FEATURE)) {
    throw new Error('[internal] rates lookup failed')
  }
  if (orgGrantedFeatures && scope?.organizationId) {
    return authorizeFeatures(required, { grantedFeatures: orgGrantedFeatures[scope.organizationId] ?? [] })
  }
  return authorizeFeatures(required, { grantedFeatures })
})

const resolveFeatureOrganizationAccess = jest.fn(async (_userId: string, required: readonly string[]) => {
  if (!orgGrantedFeatures) {
    const allowed = authorizeFeatures(required, { grantedFeatures })
    return {
      unrestricted: allowed,
      filterOrganizationIds: (candidates: Array<{ id: string }>) => (allowed ? candidates.map((c) => c.id) : []),
    }
  }
  const matching = Object.entries(orgGrantedFeatures)
    .filter(([, features]) => authorizeFeatures(required, { grantedFeatures: features }))
    .map(([orgId]) => orgId)
  return {
    unrestricted: false,
    filterOrganizationIds: (candidates: Array<{ id: string }>) =>
      candidates.map((c) => c.id).filter((id) => matching.includes(id)),
  }
})

const find = jest.fn(async (entity: unknown) => {
  if (entity === StaffTimeProject) {
    return [{
      id: projectId,
      name: 'Secret Rate Project',
      customerId,
      customerSnapshot: { name: 'Acme' },
      hourlyRate: '777.0000',
      currencyCode: 'USD',
      budgetKind: 'amount',
      budgetValue: '4242.0000',
      budgetWarnAtPercent: 80,
    }]
  }
  if (orgGrantedFeatures) {
    return Object.keys(orgGrantedFeatures).map((id) => ({ id, ancestorIds: [] }))
  }
  return []
})

const execute = jest.fn(async (_sql?: string, _params?: unknown[]): Promise<Array<Record<string, unknown>>> => [])
const em = {
  fork: () => em,
  find,
  getConnection: () => ({ execute }),
}

const query = jest.fn(async (_entity: string, _options: QueryOptions) => ({
  items: [{ ...projectRow }],
  total: 1,
}))

const commandExecute = jest.fn(async () => ({ result: { ok: true }, logEntry: null }))
const store = new Map<string, unknown>()
const cache = {
  get: jest.fn(async (key: string) => store.get(key)),
  set: async (key: string, value: unknown) => {
    store.set(key, value)
  },
}

const services: Record<string, unknown> = {
  em,
  queryEngine: { query },
  commandBus: { execute: commandExecute },
  cache,
  rbacService: { userHasAllFeatures, resolveFeatureOrganizationAccess, getGrantedFeatures: async () => grantedFeatures },
}
const container = { resolve: (name: string) => services[name] }

async function getProjects(params: Record<string, string> = {}) {
  const url = new URL('http://localhost/api/staff/timesheets/time-projects')
  url.search = new URLSearchParams(params).toString()
  return GET(new Request(url))
}

async function listJson(params: Record<string, string> = {}) {
  const response = await getProjects(params)
  expect(response.status).toBe(200)
  return response.json() as Promise<{ items: Array<Record<string, unknown>> }>
}

function assertNoMoneyKeys(item: Record<string, unknown>) {
  for (const key of ['hourly_rate', 'hourlyRate', 'currency_code', 'currencyCode', 'budget_kind', 'budgetKind', 'budget_value', 'budgetValue']) {
    expect(item).not.toHaveProperty(key)
  }
  const staff = item._staff as Record<string, unknown> | undefined
  if (staff) {
    for (const key of ['budget', 'hourlyRate', 'hourlyRateExact', 'cost', 'costExact']) {
      expect(staff).not.toHaveProperty(key)
    }
  }
}

describe('time project list money visibility (#13890)', () => {
  const previousCacheFlag = process.env.ENABLE_CRUD_API_CACHE

  beforeEach(() => {
    process.env.ENABLE_CRUD_API_CACHE = 'true'
    store.clear()
    jest.clearAllMocks()
    currentUserId = userWithoutRates
    currentAuthOrgId = organizationId
    currentScope = {
      tenantId,
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
    }
    orgGrantedFeatures = null
    execute.mockReset().mockResolvedValue([])
    mockFindOneWithDecryption.mockReset().mockResolvedValue(null)
    query.mockReset().mockImplementation(async () => ({
      items: [{ ...projectRow }],
      total: 1,
    }))
    grantedFeatures = [projectsView]
    ratesLookupFails = false
    memberProjectIds = [projectId]
    jest.mocked(resolveProjectAccess).mockImplementation(async ({ canManageAll }) => ({
      canManageAll: Boolean(canManageAll),
      projectIds: [...memberProjectIds],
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

  it.each([RATES_FEATURE, 'staff.timesheets.*', 'staff.*', '*'])('returns rate, currency, and budget for a %s grant', async (grant) => {
    currentUserId = userWithRates
    grantedFeatures = [projectsView, grant]

    const body = await listJson({ ids: projectId })

    expect(query.mock.calls[0]?.[1].fields).toEqual(
      expect.arrayContaining(['hourly_rate', 'currency_code', 'budget_kind', 'budget_value']),
    )
    expect(body.items[0]).toMatchObject({
      id: projectId,
      hourly_rate: '777.0000',
      currency_code: 'USD',
      budget_kind: 'amount',
      budget_value: '4242.0000',
      _staff: {
        budget: { kind: 'amount', value: 4242, warnAtPercent: 80 },
        hourlyRate: 777,
        hourlyRateExact: '777',
      },
    })
  })

  it('omits rate, currency, and budget on list and ?ids= for a project member without rates.view', async () => {
    const listBody = await listJson()
    const listFields = query.mock.calls[0]?.[1].fields as string[]
    for (const field of ['hourly_rate', 'currency_code', 'budget_kind', 'budget_value']) {
      expect(listFields).not.toContain(field)
    }
    assertNoMoneyKeys(listBody.items[0])
    expect(listBody.items[0]).toMatchObject({ id: projectId, name: 'Secret Rate Project' })

    const detailBody = await listJson({ ids: projectId })
    assertNoMoneyKeys(detailBody.items[0])
    expect(detailBody.items[0]).toMatchObject({ id: projectId, name: 'Secret Rate Project' })
  })

  it('fails closed when the rates feature lookup throws', async () => {
    ratesLookupFails = true
    const body = await listJson({ ids: projectId })
    assertNoMoneyKeys(body.items[0])
  })

  it.each([
    ['page export', { format: 'csv' }],
    ['full export', { format: 'csv', exportScope: 'full' }],
  ])('omits rate, currency, and budget from CSV %s without rates.view', async (_label, params) => {
    const response = await getProjects(params)
    expect(response.status).toBe(200)
    const csv = await response.text()
    expect(csv).toContain('Secret Rate Project')
    for (const forbidden of [
      'hourly_rate',
      'hourly rate',
      'currency_code',
      'currency code',
      'budget_kind',
      'budget kind',
      'budget_value',
      'budget value',
      '777',
      '4242',
      'usd',
    ]) {
      expect(csv.toLowerCase()).not.toContain(forbidden)
    }
  })

  it('does not serve a rates.view caller cached payload to a caller without rates.view', async () => {
    currentUserId = userWithRates
    grantedFeatures = [projectsView, MANAGE_PROJECTS_FEATURE, RATES_FEATURE]
    const withRatesBody = await listJson()
    expect(withRatesBody.items[0]).toHaveProperty('hourly_rate', '777.0000')
    expect(query).toHaveBeenCalledTimes(1)

    currentUserId = userWithoutRates
    grantedFeatures = [projectsView, MANAGE_PROJECTS_FEATURE]
    const withoutRatesBody = await listJson()
    assertNoMoneyKeys(withoutRatesBody.items[0])
    expect(query).toHaveBeenCalledTimes(2)

    // Same user losing rates.view also misses the rates:visible cache entry.
    currentUserId = userWithRates
    grantedFeatures = [projectsView, MANAGE_PROJECTS_FEATURE]
    const downgradedBody = await listJson()
    assertNoMoneyKeys(downgradedBody.items[0])
    expect(query).toHaveBeenCalledTimes(3)
  })

  it('rejects sorting by money fields and omits money advanced filters without rates.view', async () => {
    const sortResponse = await getProjects({ sortField: 'hourly_rate', sortDir: 'desc' })
    expect(sortResponse.status).toBe(403)

    const filterParams = serializeTree({
      root: {
        id: 'root',
        type: 'group',
        combinator: 'and',
        children: [
          { id: 'status', type: 'rule', field: 'status', operator: 'is', value: 'active' },
          { id: 'rate', type: 'rule', field: 'hourly_rate', operator: 'is_not_empty', value: null },
        ],
      },
    })
    await listJson(filterParams)
    expect(query.mock.calls[0]?.[1].filters).toEqual({
      $and: [{ id: { $in: [projectId] } }, { status: { $eq: 'active' } }],
    })
  })

  it('returns 404 with no_project_access for a non-member requesting a foreign project', async () => {
    currentUserId = nonMemberUser
    memberProjectIds = []
    const response = await getProjects({ ids: foreignProjectId })
    expect(response.status).toBe(404)
    const body = await response.json()
    expect(body).toMatchObject({ reason: NO_PROJECT_ACCESS_REASON })
    expect(JSON.stringify(body)).not.toContain('Secret Rate Project')
    expect(JSON.stringify(body)).not.toContain('777')
  })

  it('strips rate and budget fields on PUT when the caller lacks rates.view', async () => {
    grantedFeatures = [MANAGE_PROJECTS_FEATURE]
    const response = await PUT(
      new Request('http://localhost/api/staff/timesheets/time-projects', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: projectId,
          name: 'Updated Name',
          hourlyRate: null,
          budgetKind: 'none',
          budgetValue: null,
          budgetWarnAtPercent: 10,
        }),
      }),
    )
    expect(response.status).toBe(200)
    const passed = (commandExecute.mock.calls[0]?.[1] as { input: Record<string, unknown> }).input
    expect(passed).toMatchObject({ id: projectId, name: 'Updated Name' })
    for (const key of ['hourlyRate', 'budgetKind', 'budgetValue', 'budgetWarnAtPercent']) {
      expect(passed).not.toHaveProperty(key)
    }
  })

  it('passes rate and budget fields on PUT when the caller holds rates.view', async () => {
    grantedFeatures = [MANAGE_PROJECTS_FEATURE, RATES_FEATURE]
    const response = await PUT(
      new Request('http://localhost/api/staff/timesheets/time-projects', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: projectId,
          name: 'Updated Name',
          hourlyRate: '250',
          budgetKind: 'amount',
          budgetValue: '9000',
          budgetWarnAtPercent: 75,
        }),
      }),
    )
    expect(response.status).toBe(200)
    const passed = (commandExecute.mock.calls[0]?.[1] as { input: Record<string, unknown> }).input
    expect(passed).toMatchObject({
      id: projectId,
      name: 'Updated Name',
      hourlyRate: '250',
      budgetKind: 'amount',
      budgetValue: '9000',
      budgetWarnAtPercent: 75,
    })
  })

  it('under All organizations with rates.view only in org B, strips org A money fields while keeping org B money fields and rejects money sort (#13913)', async () => {
    currentAuthOrgId = null
    currentScope = {
      tenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    }
    orgGrantedFeatures = {
      [organizationId]: [projectsView, MANAGE_PROJECTS_FEATURE],
      [secondOrganizationId]: [projectsView, MANAGE_PROJECTS_FEATURE, RATES_FEATURE],
    }
    query.mockResolvedValue({
      items: [
        { ...projectRow, id: projectId, organization_id: organizationId, name: 'Org A Project' },
        { ...projectRow, id: secondProjectId, organization_id: secondOrganizationId, name: 'Org B Project' },
      ],
      total: 2,
    })

    const body = await listJson()
    expect(body.items).toHaveLength(2)
    assertNoMoneyKeys(body.items[0])
    expect(body.items[1]).toMatchObject({
      id: secondProjectId,
      hourly_rate: '777.0000',
      currency_code: 'USD',
      budget_kind: 'amount',
      budget_value: '4242.0000',
    })

    // Sorting by a money field must be rejected when rates.view is not unrestricted across all visible orgs
    const sortRes = await getProjects({ sortField: 'hourly_rate', sortDir: 'asc' })
    expect(sortRes.status).toBe(403)

    // PUT on org A project must strip money fields; PUT on org B project keeps them
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: projectId, organizationId })
    const putA = await PUT(
      new Request('http://localhost/api/staff/timesheets/time-projects', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: projectId, name: 'Updated A', hourlyRate: '999', budgetKind: 'amount', budgetValue: '5000' }),
      }),
    )
    expect(putA.status).toBe(200)
    const inputA = (commandExecute.mock.calls[0]?.[1] as { input: Record<string, unknown> }).input
    expect(inputA).not.toHaveProperty('hourlyRate')
    expect(inputA).not.toHaveProperty('budgetValue')

    mockFindOneWithDecryption.mockResolvedValueOnce({ id: secondProjectId, organizationId: secondOrganizationId })
    const putB = await PUT(
      new Request('http://localhost/api/staff/timesheets/time-projects', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: secondProjectId, name: 'Updated B', hourlyRate: '250', budgetKind: 'amount', budgetValue: '9000' }),
      }),
    )
    expect(putB.status).toBe(200)
    const inputB = (commandExecute.mock.calls[1]?.[1] as { input: Record<string, unknown> }).input
    expect(inputB).toMatchObject({ id: secondProjectId, hourlyRate: '250', budgetValue: '9000' })
  })

  it('decorates entryCount, lockedEntryCount, and currencyLocked per organization under All organizations (#13913)', async () => {
    const thirdProjectId = '55555555-5555-4555-8555-555555555598'
    currentAuthOrgId = organizationId
    currentScope = {
      tenantId,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    }
    orgGrantedFeatures = {
      [organizationId]: [projectsView, MANAGE_PROJECTS_FEATURE, RATES_FEATURE],
      [secondOrganizationId]: [projectsView, MANAGE_PROJECTS_FEATURE, RATES_FEATURE],
    }
    query.mockResolvedValue({
      items: [
        { ...projectRow, id: projectId, organization_id: organizationId, name: 'Org A Project' },
        { ...projectRow, id: secondProjectId, organization_id: secondOrganizationId, name: 'Org B Project With Entries' },
        { ...projectRow, id: thirdProjectId, organization_id: secondOrganizationId, name: 'Org B Project Empty' },
      ],
      total: 3,
    })
    execute.mockImplementation(async (sql?: string, params?: unknown[]) => {
      if (!sql?.includes('COUNT(locked_report_id)')) return []
      const orgParam = params?.[1]
      if (orgParam === organizationId) {
        return [{ time_project_id: projectId, entry_count: '5', locked_entry_count: '2' }]
      }
      if (orgParam === secondOrganizationId) {
        return [{ time_project_id: secondProjectId, entry_count: '3', locked_entry_count: '0' }]
      }
      return []
    })

    const body = await listJson()

    expect(body.items).toHaveLength(3)
    expect(body.items[0]).toMatchObject({
      id: projectId,
      entryCount: 5,
      lockedEntryCount: 2,
      currencyLocked: true,
    })
    expect(body.items[1]).toMatchObject({
      id: secondProjectId,
      entryCount: 3,
      lockedEntryCount: 0,
      currencyLocked: true,
    })
    expect(body.items[2]).toMatchObject({
      id: thirdProjectId,
      entryCount: 0,
      lockedEntryCount: 0,
      currencyLocked: false,
    })
    const currencyLockCalls = execute.mock.calls.filter(([sql]) => sql?.includes('COUNT(locked_report_id)'))
    expect(currencyLockCalls).toHaveLength(2)
    expect(currencyLockCalls[0]?.[1]).toEqual([tenantId, organizationId, projectId])
    expect(currencyLockCalls[1]?.[1]).toEqual([tenantId, secondOrganizationId, secondProjectId, thirdProjectId])
  })

  it('decorates currency lock per org and enforces per-org rates.view on GET and PUT under parent+descendant selection (#13913)', async () => {
    currentAuthOrgId = organizationId
    currentScope = {
      tenantId,
      selectedId: organizationId,
      filterIds: [organizationId, secondOrganizationId],
      allowedIds: [organizationId, secondOrganizationId],
    }
    orgGrantedFeatures = {
      [organizationId]: [projectsView, MANAGE_PROJECTS_FEATURE, RATES_FEATURE],
      [secondOrganizationId]: [projectsView, MANAGE_PROJECTS_FEATURE],
    }
    query.mockResolvedValue({
      items: [
        { ...projectRow, id: projectId, organization_id: organizationId, name: 'Parent Org Project' },
        { ...projectRow, id: secondProjectId, organization_id: secondOrganizationId, name: 'Child Org Project' },
      ],
      total: 2,
    })
    execute.mockImplementation(async (sql?: string, params?: unknown[]) => {
      if (!sql?.includes('COUNT(locked_report_id)')) return []
      const orgParam = params?.[1]
      if (orgParam === organizationId) {
        return [{ time_project_id: projectId, entry_count: '2', locked_entry_count: '0' }]
      }
      if (orgParam === secondOrganizationId) {
        return [{ time_project_id: secondProjectId, entry_count: '4', locked_entry_count: '1' }]
      }
      return []
    })

    const body = await listJson()

    expect(body.items).toHaveLength(2)
    expect(body.items[0]).toMatchObject({
      id: projectId,
      hourly_rate: '777.0000',
      entryCount: 2,
      lockedEntryCount: 0,
      currencyLocked: true,
    })
    assertNoMoneyKeys(body.items[1])
    expect(body.items[1]).toMatchObject({
      id: secondProjectId,
      entryCount: 4,
      lockedEntryCount: 1,
      currencyLocked: true,
    })
    const currencyLockCalls = execute.mock.calls.filter(([sql]) => sql?.includes('COUNT(locked_report_id)'))
    expect(currencyLockCalls).toHaveLength(2)
    expect(currencyLockCalls[0]?.[1]).toEqual([tenantId, organizationId, projectId])
    expect(currencyLockCalls[1]?.[1]).toEqual([tenantId, secondOrganizationId, secondProjectId])

    // Money sort must be rejected because orgChild lacks rates.view
    const sortRes = await getProjects({ sortField: 'hourly_rate', sortDir: 'asc' })
    expect(sortRes.status).toBe(403)

    // PUT on child org project must check rates.view on secondOrganizationId (not selected parent organizationId)
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: secondProjectId, organizationId: secondOrganizationId })
    const putChild = await PUT(
      new Request('http://localhost/api/staff/timesheets/time-projects', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: secondProjectId,
          name: 'Updated Child',
          hourlyRate: '999',
          budgetKind: 'amount',
          budgetValue: '5000',
        }),
      }),
    )
    expect(putChild.status).toBe(200)
    const childInput = (commandExecute.mock.calls[0]?.[1] as { input: Record<string, unknown> }).input
    expect(childInput).toMatchObject({ id: secondProjectId, name: 'Updated Child' })
    expect(childInput).not.toHaveProperty('hourlyRate')
    expect(childInput).not.toHaveProperty('budgetValue')
  })

  it('fails closed on money fields and skips currency-lock queries when filterIds is empty despite stale selectedId (#13913)', async () => {
    currentAuthOrgId = organizationId
    currentScope = {
      tenantId,
      selectedId: organizationId,
      filterIds: [],
      allowedIds: [],
    }
    grantedFeatures = [projectsView, MANAGE_PROJECTS_FEATURE, RATES_FEATURE]

    const body = await listJson()
    expect(body.items).toEqual([])
    const currencyLockCalls = execute.mock.calls.filter(([sql]) => sql?.includes('COUNT(locked_report_id)'))
    expect(currencyLockCalls).toHaveLength(0)

    const putRes = await PUT(
      new Request('http://localhost/api/staff/timesheets/time-projects', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: projectId,
          name: 'Updated Name',
          hourlyRate: '250',
          budgetKind: 'amount',
          budgetValue: '9000',
        }),
      }),
    )
    expect(putRes.status).toBe(403)
    expect(commandExecute).not.toHaveBeenCalled()
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })
})
