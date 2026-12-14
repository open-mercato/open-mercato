import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'

jest.mock('../lib/access', () => ({
  resolveAccessForUser: jest.fn(async (_container: unknown, _em: unknown, userId: string, scope: { tenantId: string; organizationId: string }) => ({
    userId,
    ...scope,
    userFeatures: new Set(['*']),
    roleIds: new Set<string>(),
  })),
}))

jest.mock('../lib/execute', () => ({
  ...jest.requireActual('../lib/execute'),
  executeReport: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => mockTelemetry,
}))

const mockTelemetry = { reportError: jest.fn() }

import { __setDatasetSource } from '../lib/datasets-registry'
import { executeReport } from '../lib/execute'
import {
  buildExampleDashboardLayout,
  buildExampleReports,
  computeExampleGaugeTarget,
  EXAMPLE_GAUGE_FALLBACK_TARGET,
  OPEN_DEAL_STATUSES,
  roundUpToTwoSignificantDigits,
  seedReportExamples,
  type SeedExamplesInput,
} from '../lib/seed-examples'
import { dashboardCreateSchema, folderCreateSchema, reportCreateSchema } from '../data/validators'
import { assertDefinitionSavable } from '../commands/shared'
import { Report, ReportDashboard } from '../data/entities'
import { datasets as customerDatasets } from '../../customers/reports'
import { datasets as salesDatasets } from '../../sales/reports'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ROOT = '33333333-3333-4333-8333-333333333333'
const ADMIN = '44444444-4444-4444-8444-444444444444'
const EMPLOYEE = '55555555-5555-4555-8555-555555555555'

const allDatasets: Dataset[] = [...customerDatasets, ...salesDatasets] as Dataset[]

function useDatasets(list: readonly Dataset[]) {
  const byId = new Map(list.map((dataset) => [dataset.id, dataset]))
  __setDatasetSource({ list: () => [...list], get: (id) => byId.get(id), ids: () => Array.from(byId.keys()) })
}

const translate = (key: string, fallback: string) => fallback
const executeReportMock = executeReport as jest.MockedFunction<typeof executeReport>

function bookedRun(value: unknown) {
  executeReportMock.mockImplementation(async () => ({
    mode: 'sync',
    rows: [{ 'Booked (net)': value }],
    total: 1,
    meta: { duration_ms: 1, truncated: false, cap: 1, columns: [] },
  }) as unknown as Awaited<ReturnType<typeof executeReport>>)
}

type Call = { id: string; input: Record<string, unknown>; ctx: Record<string, unknown> }

function harness(options: { users?: string[]; admins?: string[]; existing?: { reports?: number; dashboards?: number }; root?: boolean } = {}) {
  const state = { reports: options.existing?.reports ?? 0, dashboards: options.existing?.dashboards ?? 0, ids: 0 }
  const calls: Call[] = []
  const nextId = () => `00000000-0000-4000-8000-${String(++state.ids).padStart(12, '0')}`
  const em = {
    count: jest.fn(async (entity: unknown) => (entity === Report ? state.reports : entity === ReportDashboard ? state.dashboards : 0)),
    findOne: jest.fn(async () => (options.root === false ? null : { id: ROOT, kind: 'public', parentFolderId: null })),
  }
  const commandBus = {
    execute: jest.fn(async (id: string, { input, ctx }: { input: Record<string, unknown>; ctx: Record<string, unknown> }) => {
      calls.push({ id, input, ctx })
      if (id === 'reports.folder.create') return { result: { folderId: nextId() }, logEntry: null }
      if (id === 'reports.report.create') {
        state.reports += 1
        return { result: { reportId: nextId() }, logEntry: null }
      }
      if (id === 'reports.dashboard.create') {
        state.dashboards += 1
        return { result: { dashboardId: nextId() }, logEntry: null }
      }
      throw new Error(`[internal] unexpected command ${id}`)
    }),
  }
  const users = options.users ?? [EMPLOYEE, ADMIN]
  const admins = new Set(options.admins ?? [ADMIN])
  const queryEngine = { query: jest.fn(async () => ({ items: users.map((id) => ({ id })), total: users.length, page: 1, pageSize: 50 })) }
  const rbacService = { userHasAllFeatures: jest.fn(async (userId: string, required: string[]) => admins.has(userId) && required.includes('reports.admin')) }
  const services: Record<string, unknown> = { commandBus, queryEngine, rbacService, em }
  const container = { resolve: (name: string) => services[name] } as unknown as AwilixContainer
  const input: SeedExamplesInput = { em: em as unknown as EntityManager, container, tenantId: TENANT, organizationId: ORG, translate }
  return { input, calls, em, queryEngine, rbacService, commandBus }
}

describe('reports seedExamples', () => {
  beforeEach(() => {
    useDatasets(allDatasets)
    executeReportMock.mockReset()
    mockTelemetry.reportError.mockReset()
    bookedRun('18734.00')
  })
  afterAll(() => __setDatasetSource(null))

  it('creates the Examples folder, six reports and the Company Dashboard as the first admin', async () => {
    const { input, calls, queryEngine } = harness()
    const result = await seedReportExamples(input)

    expect(result.status).toBe('seeded')
    expect(calls.map((call) => call.id)).toEqual([
      'reports.folder.create',
      'reports.report.create',
      'reports.report.create',
      'reports.report.create',
      'reports.report.create',
      'reports.report.create',
      'reports.report.create',
      'reports.dashboard.create',
    ])
    for (const call of calls) {
      expect(call.ctx).toMatchObject({ systemActor: true, selectedOrganizationId: ORG, auth: { sub: ADMIN, tenantId: TENANT, orgId: ORG } })
    }
    expect(queryEngine.query).toHaveBeenCalledWith('auth:user', expect.objectContaining({ tenantId: TENANT, organizationId: ORG }))

    const folder = folderCreateSchema.parse(calls[0].input)
    expect(folder).toMatchObject({ parentFolderId: ROOT, kind: 'public', name: 'Examples' })

    const reports = calls.filter((call) => call.id === 'reports.report.create').map((call) => reportCreateSchema.parse(call.input))
    expect(reports.map((report) => [report.name, report.type, report.datasetId])).toEqual([
      ['Open sales pipeline', 'grouped', 'customers.deals'],
      ['Sales pipeline funnel', 'chart', 'customers.deals'],
      ['Weekly orders by status', 'chart', 'sales.orders'],
      ['Top customers', 'grouped', 'sales.orders'],
      ['Orders booked, last 30 days', 'summary', 'sales.orders'],
      ['Sales qualified leads', 'summary', 'customers.deals'],
    ])
    for (const report of reports) {
      await expect(assertDefinitionSavable(report.datasetId, report.definition as ReportDefinition, new Set(['*']))).resolves.toBeUndefined()
    }

    expect(executeReportMock).toHaveBeenCalledTimes(1)
    const [, run] = executeReportMock.mock.calls[0]
    expect(run).toMatchObject({ userId: ADMIN, tenantId: TENANT, organizationId: ORG, definition: reports[4].definition })
    expect(run.dataset.id).toBe('sales.orders')
    expect(run.aggregateDeps?.em).toBe(input.em)

    const dashboard = dashboardCreateSchema.parse(calls[7].input)
    expect(dashboard.name).toBe('Company Dashboard')
    const ids = result.status === 'seeded' ? result.reportIds : {}
    expect(dashboard.layout.tiles.map((tile) => [tile.id, tile.kind, tile.reportId, tile.x, tile.y, tile.w, tile.h])).toEqual([
      ['tile_1', 'metric', ids.salesQualifiedLeads, 0, 0, 6, 3],
      ['tile_2', 'gauge', ids.ordersBooked, 6, 0, 6, 3],
      ['tile_3', 'report', ids.openPipeline, 0, 3, 6, 4],
      ['tile_4', 'report', ids.pipelineFunnel, 6, 3, 6, 4],
      ['tile_5', 'report', ids.weeklyOrders, 0, 7, 6, 4],
      ['tile_6', 'report', ids.topCustomers, 6, 7, 6, 4],
    ])
    expect(dashboard.layout.tiles[0].metric).toEqual({ measure: 'Sales qualified leads', comparison: 'none' })
    expect(dashboard.layout.tiles[1].gauge).toEqual({
      measure: 'Booked (net)',
      min: 0,
      max: 42000,
      bands: [
        { upTo: 14000, tone: 'error' },
        { upTo: 28000, tone: 'warning' },
        { upTo: null, tone: 'success' },
      ],
    })
  })

  it('falls back to the fixed gauge target when the run finds nothing', async () => {
    bookedRun(null)
    const { input, calls } = harness()
    await seedReportExamples(input)
    const dashboard = dashboardCreateSchema.parse(calls.find((call) => call.id === 'reports.dashboard.create')!.input)
    expect(dashboard.layout.tiles.find((tile) => tile.kind === 'gauge')?.gauge?.max).toBe(EXAMPLE_GAUGE_FALLBACK_TARGET)
    expect(mockTelemetry.reportError).not.toHaveBeenCalled()
  })

  it('falls back to the fixed gauge target and reports the error when the run throws', async () => {
    executeReportMock.mockRejectedValue(new Error('[internal] boom'))
    const { input, calls } = harness()
    const result = await seedReportExamples(input)
    expect(result.status === 'seeded' ? Object.keys(result.reportIds) : []).toHaveLength(6)
    const dashboard = dashboardCreateSchema.parse(calls.find((call) => call.id === 'reports.dashboard.create')!.input)
    expect(dashboard.layout.tiles.find((tile) => tile.kind === 'gauge')?.gauge?.max).toBe(EXAMPLE_GAUGE_FALLBACK_TARGET)
    expect(mockTelemetry.reportError).toHaveBeenCalledWith(expect.any(Error), { module: 'reports', code: 'reports.seed_example_failed' })
  })

  it('writes definitions with the planned shape', () => {
    const [pipeline, funnel, weekly, top, booked, leads] = buildExampleReports(translate).map((example) => example.definition)
    expect(pipeline).toMatchObject({
      type: 'grouped',
      groupBy: ['pipeline_stage'],
      sort: [],
      filters: [{ kind: 'literal', field: 'status', op: 'in', value: [...OPEN_DEAL_STATUSES] }],
      formulas: [{ alias: 'weighted_value', kind: 'money', expr: 'value_amount * probability / 100' }],
      measures: [
        { field: 'id', aggregation: 'count' },
        { field: 'value_amount', aggregation: 'sum' },
        { field: 'weighted_value', aggregation: 'sum', alias: 'Weighted value' },
      ],
    })
    expect(funnel).toMatchObject({ type: 'chart', chart: { type: 'funnel', xField: 'pipeline_stage', yFields: ['Total value'] } })
    expect(weekly).toMatchObject({
      type: 'chart',
      granularity: { placed_at: 'week' },
      filters: [{ kind: 'relative_date', field: 'placed_at', op: 'within', anchor: 'start_of_week', offset: -11, unit: 'week' }],
      chart: { type: 'bar', xField: 'placed_at', seriesField: 'status', stacked: true, yFields: ['Orders'] },
    })
    expect(top).toMatchObject({ type: 'grouped', groupBy: ['customer_entity_id'], sort: [{ field: 'Net revenue', dir: 'desc' }], limit: 10 })
    expect(booked).toEqual({
      type: 'summary',
      measures: [{ field: 'grand_total_net_amount', aggregation: 'sum', alias: 'Booked (net)' }],
      filters: [{ kind: 'relative_date', field: 'placed_at', op: 'within', anchor: 'today', offset: -30, unit: 'day' }],
    })
    expect(leads).toEqual({
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'Sales qualified leads' }],
      filters: [{ kind: 'literal', field: 'pipeline_stage', op: 'eq', value: 'sales_qualified_lead' }],
    })
  })

  it('uses the tenant-locale translations for names and column headers', async () => {
    const { input, calls } = harness()
    input.translate = (key, fallback) => (key.startsWith('reports.examples.') ? `pl:${key.slice('reports.examples.'.length)}` : fallback)
    await seedReportExamples(input)
    const pipeline = reportCreateSchema.parse(calls[1].input)
    expect(pipeline.name).toBe('pl:openPipeline.name')
    expect(calls[0].input.name).toBe('pl:folder')
    expect((pipeline.definition as { measures: Array<{ alias?: string }> }).measures.map((measure) => measure.alias)).toEqual([
      'pl:measures.deals',
      'pl:measures.totalValue',
      'pl:measures.weightedValue',
    ])
    await expect(assertDefinitionSavable(pipeline.datasetId, pipeline.definition as ReportDefinition, new Set(['*']))).resolves.toBeUndefined()
  })

  it('skips everything when the organization already has reports', async () => {
    const { input, calls, queryEngine } = harness({ existing: { reports: 1 } })
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'content_exists' })
    expect(calls).toEqual([])
    expect(queryEngine.query).not.toHaveBeenCalled()
  })

  it('skips everything when the organization already has a dashboard', async () => {
    const { input, calls } = harness({ existing: { dashboards: 1 } })
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'content_exists' })
    expect(calls).toEqual([])
  })

  it('is idempotent: a second call creates nothing', async () => {
    const { input, calls } = harness()
    await seedReportExamples(input)
    const created = calls.length
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'content_exists' })
    expect(calls).toHaveLength(created)
  })

  it('creates only the reports whose dataset is registered', async () => {
    useDatasets(customerDatasets as Dataset[])
    const { input, calls } = harness()
    const result = await seedReportExamples(input)
    expect(result.status === 'seeded' ? Object.keys(result.reportIds) : []).toEqual(['openPipeline', 'pipelineFunnel', 'salesQualifiedLeads'])
    expect(executeReportMock).not.toHaveBeenCalled()
    const dashboard = dashboardCreateSchema.parse(calls.find((call) => call.id === 'reports.dashboard.create')!.input)
    expect(dashboard.layout.tiles.map((tile) => [tile.kind, tile.x, tile.y])).toEqual([['metric', 0, 0], ['report', 0, 3], ['report', 6, 3]])
  })

  it('skips when no example dataset is registered', async () => {
    useDatasets([])
    const { input, calls } = harness()
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'no_datasets' })
    expect(calls).toEqual([])
  })

  it('skips without an admin or super admin owner', async () => {
    const { input, calls, rbacService } = harness({ admins: [] })
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'no_owner' })
    expect(calls).toEqual([])
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(EMPLOYEE, ['reports.admin'], { tenantId: TENANT, organizationId: ORG })
  })

  it('skips when the public root folder is missing', async () => {
    const { input, calls } = harness({ root: false })
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'no_public_root' })
    expect(calls).toEqual([])
  })

  it('keeps seeding when one report fails and still builds the dashboard from the rest', async () => {
    const { input, calls, commandBus } = harness()
    const original = commandBus.execute.getMockImplementation()!
    let reportCalls = 0
    commandBus.execute.mockImplementation(async (id, options) => {
      if (id === 'reports.report.create' && ++reportCalls === 2) throw new Error('[internal] boom')
      return original(id, options)
    })
    const result = await seedReportExamples(input)
    expect(result.status === 'seeded' ? Object.keys(result.reportIds) : []).toEqual(['openPipeline', 'weeklyOrders', 'topCustomers', 'ordersBooked', 'salesQualifiedLeads'])
    const dashboard = dashboardCreateSchema.parse(calls.find((call) => call.id === 'reports.dashboard.create')!.input)
    expect(dashboard.layout.tiles).toHaveLength(5)
  })
})

describe('reports seed gauge target', () => {
  it.each([
    [41631.11, 42000],
    [42000, 42000],
    [99.5, 100],
    [1, 1],
    [0.123, 0.13],
    [1234567, 1300000],
  ])('rounds %p up to two significant digits as %p', (value, expected) => {
    expect(roundUpToTwoSignificantDigits(value)).toBe(expected)
  })

  it('targets the booked value at about 45%', () => {
    expect(computeExampleGaugeTarget(18734)).toBe(42000)
    expect(computeExampleGaugeTarget(4500)).toBe(10000)
  })

  it.each([[0], [-5], [null], [Number.NaN]])('falls back to the fixed target for %p', (value) => {
    expect(computeExampleGaugeTarget(value)).toBe(EXAMPLE_GAUGE_FALLBACK_TARGET)
  })
})

describe('reports example dashboard layout', () => {
  const reports = [
    { reportId: 'r1', mode: 'inline' as const },
    { reportId: 'r2', mode: 'inline' as const },
    { reportId: 'r3', mode: 'inline' as const },
  ]
  const positions = (input: Parameters<typeof buildExampleDashboardLayout>[0]) =>
    buildExampleDashboardLayout(input).tiles.map((tile) => [tile.id, tile.kind, tile.reportId, tile.x, tile.y])

  it('puts the metric and gauge above the report grid', () => {
    expect(positions({ metric: { reportId: 'm', measure: 'Leads' }, gauge: { reportId: 'g', measure: 'Booked', target: 9000 }, reports })).toEqual([
      ['tile_1', 'metric', 'm', 0, 0],
      ['tile_2', 'gauge', 'g', 6, 0],
      ['tile_3', 'report', 'r1', 0, 3],
      ['tile_4', 'report', 'r2', 6, 3],
      ['tile_5', 'report', 'r3', 0, 7],
    ])
  })

  it('keeps the top row with only the gauge', () => {
    const layout = buildExampleDashboardLayout({ gauge: { reportId: 'g', measure: 'Booked', target: 9000 }, reports: reports.slice(0, 1) })
    expect(layout.tiles.map((tile) => [tile.id, tile.kind, tile.x, tile.y])).toEqual([
      ['tile_1', 'gauge', 6, 0],
      ['tile_2', 'report', 0, 3],
    ])
    expect(layout.tiles[0].gauge?.bands).toEqual([
      { upTo: 3000, tone: 'error' },
      { upTo: 6000, tone: 'warning' },
      { upTo: null, tone: 'success' },
    ])
  })

  it('keeps the top row with only the metric', () => {
    expect(positions({ metric: { reportId: 'm', measure: 'Leads' }, reports: reports.slice(0, 2) })).toEqual([
      ['tile_1', 'metric', 'm', 0, 0],
      ['tile_2', 'report', 'r1', 0, 3],
      ['tile_3', 'report', 'r2', 6, 3],
    ])
  })

  it('starts the report grid at the top without a metric or gauge', () => {
    expect(positions({ metric: null, gauge: null, reports })).toEqual([
      ['tile_1', 'report', 'r1', 0, 0],
      ['tile_2', 'report', 'r2', 6, 0],
      ['tile_3', 'report', 'r3', 0, 4],
    ])
  })
})
