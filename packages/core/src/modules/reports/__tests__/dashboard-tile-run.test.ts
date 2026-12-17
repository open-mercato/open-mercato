const loadScopedReportMock = jest.fn()
const canRunReportMock = jest.fn()
const loadDatasetMock = jest.fn()
const readMaterializedResultMock = jest.fn()

jest.mock('../lib/report-access', () => ({
  loadScopedReport: (...args: unknown[]) => loadScopedReportMock(...args),
  canRunReport: (...args: unknown[]) => canRunReportMock(...args),
}))
jest.mock('../lib/datasets-registry', () => ({
  loadDataset: (...args: unknown[]) => loadDatasetMock(...args),
}))
jest.mock('../lib/materialize', () => ({
  readMaterializedResult: (...args: unknown[]) => readMaterializedResultMock(...args),
}))
jest.mock('../lib/queues', () => ({
  getMaterializeRefreshQueue: () => ({ enqueue: jest.fn(async () => undefined) }),
}))

import type { DashboardTileInput } from '../data/validators'
import { bindDefinitionFilters, type ExecutionInput } from '../lib/execute'
import type { TieredRunOutcome } from '../lib/tiered-run'
import { runDashboardTile, type TileRunContext } from '../lib/dashboard-tile-run'

const REPORT_ID = '11111111-1111-4111-8111-111111111111'
const NOW = new Date('2026-12-03T12:00:00.000Z')

const dataset = {
  id: 'sales.orders',
  entityId: 'sales:sales_order',
  recordHref: '/backend/sales/orders/{id}',
  fields: [
    { key: 'id', kind: 'uuid' },
    { key: 'status', kind: 'text' },
    { key: 'region', kind: 'text' },
    { key: 'amount', kind: 'float' },
    { key: 'margin', kind: 'float' },
    { key: 'placedAt', kind: 'datetime' },
  ],
  fieldAcl: { margin: ['sales.margin.view'] },
  parameters: [{ key: 'period', kind: 'date_range' }],
}

function report(definition: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: REPORT_ID,
    datasetId: 'sales.orders',
    tenantId: 't1',
    organizationId: 'o1',
    definitionJson: definition,
    parametersJson: [{ key: 'period', kind: 'date_range' }],
    materializationJson: null,
    cacheTtlSeconds: null,
    ...extra,
  }
}

function access(userId: string, features: string[]) {
  return { userId, tenantId: 't1', organizationId: 'o1', userFeatures: new Set(features), roleIds: new Set<string>() }
}

function ok(rows: Record<string, unknown>[]): TieredRunOutcome {
  return { status: 'ok', mode: 'full', estimateRows: null, result: { rows, total: rows.length, meta: { columns: [], fields: [] } } as never }
}

function context(runner: TileRunContext['runner'], overrides: Partial<TileRunContext> = {}): TileRunContext {
  return {
    em: {} as never,
    container: {} as never,
    queryEngine: {} as never,
    cacheService: null,
    now: NOW,
    dashboardId: 'd1',
    runAccess: access('viewer', ['reports.view', 'sales.margin.view']),
    viewerAccess: access('viewer', ['reports.view', 'sales.margin.view']),
    dashboardParams: {},
    dashboardParameterDefs: [],
    filterConfig: { filters: [], mappings: {} },
    tier: 'interactive',
    refresh: false,
    runner,
    ...overrides,
  }
}

beforeEach(() => {
  loadScopedReportMock.mockReset()
  canRunReportMock.mockReset().mockResolvedValue(true)
  loadDatasetMock.mockReset().mockResolvedValue(dataset)
  readMaterializedResultMock.mockReset().mockResolvedValue({ hit: false })
})

const groupedRevenue = {
  type: 'grouped',
  fields: ['status'],
  groupBy: ['status'],
  measures: [{ field: 'amount', aggregation: 'sum', alias: 'revenue' }],
  filters: [{ kind: 'parameter', field: 'placedAt', op: 'between', parameter: 'period' }],
  sort: [],
}

describe('runDashboardTile', () => {
  it('returns text tiles without running anything', async () => {
    const runner = jest.fn()
    const tile = { id: 'tile_t', kind: 'text', x: 0, y: 0, w: 4, h: 2, mode: 'inline', text: { markdown: '# Hi' } } as DashboardTileInput
    const result = await runDashboardTile(tile, context(runner))
    expect(result).toMatchObject({ tileId: 'tile_t', status: 'ok', kind: 'text' })
    expect(runner).not.toHaveBeenCalled()
  })

  it('runs a report tile with mapped dashboard filters and reports ignored ones', async () => {
    loadScopedReportMock.mockResolvedValue(report(groupedRevenue))
    const inputs: ExecutionInput[] = []
    const runner = jest.fn(async (input: ExecutionInput) => { inputs.push(input); return ok([{ status: 'paid', revenue: 10 }]) })
    const tile = { id: 'tile_1', kind: 'report', reportId: REPORT_ID, x: 0, y: 0, w: 6, h: 4, mode: 'inline' } as DashboardTileInput
    const result = await runDashboardTile(tile, context(runner, {
      filterConfig: {
        filters: [
          { id: 'region', label: 'Region', mode: 'multi', source: { type: 'static', options: [{ value: 'EU' }] } },
          { id: 'owner', label: 'Owner', mode: 'single', source: { type: 'static', options: [{ value: 'me' }] } },
        ],
        mappings: { tile_1: { region: 'region' } },
      },
      filterValues: { region: ['EU'], owner: 'me' },
    }))
    expect(result).toMatchObject({ status: 'ok', rows: [{ status: 'paid', revenue: 10 }], filters: { applied: ['region'], ignored: ['owner'] }, asOf: NOW.toISOString() })
    expect(inputs[0].definition.filters).toContainEqual({ kind: 'literal', field: 'region', op: 'in', value: ['EU'] })
    expect(readMaterializedResultMock).not.toHaveBeenCalled()
  })

  it('serves a materialised result when no dashboard filter narrows the tile', async () => {
    loadScopedReportMock.mockResolvedValue(report(groupedRevenue, { materializationJson: { enabled: true } }))
    readMaterializedResultMock.mockResolvedValue({ hit: true, stale: false, result: { rows: [{ revenue: 1 }], total: 1, meta: { asOf: '2026-12-03T06:00:00.000Z' } } })
    const runner = jest.fn()
    const tile = { id: 'tile_1', kind: 'report', reportId: REPORT_ID, x: 0, y: 0, w: 6, h: 4, mode: 'inline' } as DashboardTileInput
    const result = await runDashboardTile(tile, context(runner))
    expect(result).toMatchObject({ status: 'ok', materialized: true, asOf: '2026-12-03T06:00:00.000Z' })
    expect(runner).not.toHaveBeenCalled()
  })

  it('computes a metric with target, tone and a previous-period comparison', async () => {
    loadScopedReportMock.mockResolvedValue(report(groupedRevenue))
    const inputs: ExecutionInput[] = []
    const runner = jest.fn(async (input: ExecutionInput) => {
      inputs.push(input)
      return ok([{ revenue: inputs.length === 1 ? 120 : 100 }])
    })
    const tile = {
      id: 'tile_m',
      kind: 'metric',
      reportId: REPORT_ID,
      x: 0, y: 0, w: 3, h: 2,
      mode: 'inline',
      metric: { measure: 'revenue', comparison: 'previous_period', target: { source: 'number', value: 150 }, thresholds: [{ upTo: 100, tone: 'error' }, { upTo: null, tone: 'success' }] },
    } as DashboardTileInput
    const result = await runDashboardTile(tile, context(runner, { dashboardParams: { period: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-30T23:59:59.999Z' } } }))
    expect(result.status).toBe('ok')
    expect(result.metric).toEqual({
      value: 120,
      label: null,
      target: 150,
      tone: 'success',
      comparison: 'previous_period',
      comparisonAvailable: true,
      previous: 100,
      delta: 20,
      ratio: 0.2,
    })
    expect(inputs).toHaveLength(2)
    expect(inputs[0].definition).toMatchObject({ type: 'summary', measures: [{ alias: 'revenue' }] })
    expect(JSON.stringify(inputs[1].definition.filters)).toContain('2026-10-01T00:00:00.000Z')
  })

  it('marks the comparison unavailable when the report has no date range', async () => {
    loadScopedReportMock.mockResolvedValue(report({ ...groupedRevenue, filters: [] }))
    const runner = jest.fn(async () => ok([{ revenue: 5 }]))
    const tile = { id: 'tile_m', kind: 'metric', reportId: REPORT_ID, x: 0, y: 0, w: 3, h: 2, mode: 'inline', metric: { measure: 'revenue', comparison: 'same_period_last_year' } } as DashboardTileInput
    const result = await runDashboardTile(tile, context(runner))
    expect(result.metric).toMatchObject({ value: 5, comparisonAvailable: false, previous: null })
    expect(runner).toHaveBeenCalledTimes(1)
  })

  it('computes a gauge fraction and band tone', async () => {
    loadScopedReportMock.mockResolvedValue(report(groupedRevenue))
    const runner = jest.fn(async () => ok([{ revenue: 75 }]))
    const tile = { id: 'tile_g', kind: 'gauge', reportId: REPORT_ID, x: 0, y: 0, w: 3, h: 3, mode: 'inline', gauge: { measure: 'revenue', min: 50, max: 100, bands: [{ upTo: 60, tone: 'error' }, { upTo: 80, tone: 'warning' }] } } as DashboardTileInput
    const result = await runDashboardTile(tile, context(runner))
    expect(result.gauge).toEqual({
      value: 75,
      min: 50,
      max: 100,
      fraction: 0.5,
      tone: 'warning',
      segments: [
        { from: 0, to: 0.2, upTo: 60, tone: 'error' },
        { from: 0.2, to: 0.6, upTo: 80, tone: 'warning' },
        { from: 0.6, to: 1, upTo: 100, tone: 'neutral' },
      ],
    })
  })

  it('reports an unknown measure as a tile error', async () => {
    loadScopedReportMock.mockResolvedValue(report(groupedRevenue))
    const tile = { id: 'tile_m', kind: 'metric', reportId: REPORT_ID, x: 0, y: 0, w: 3, h: 2, mode: 'inline', metric: { measure: 'nope', comparison: 'none' } } as DashboardTileInput
    const result = await runDashboardTile(tile, context(jest.fn()))
    expect(result).toMatchObject({ status: 'error', error: { code: 'measure_not_found' } })
  })

  it('reports too-heavy tiles instead of failing', async () => {
    loadScopedReportMock.mockResolvedValue(report(groupedRevenue))
    const runner = jest.fn(async (): Promise<TieredRunOutcome> => ({ status: 'too_heavy', reason: 'scan_rows', estimateRows: 9_000_000 }))
    const tile = { id: 'tile_1', kind: 'report', reportId: REPORT_ID, x: 0, y: 0, w: 6, h: 4, mode: 'inline' } as DashboardTileInput
    const result = await runDashboardTile(tile, context(runner))
    expect(result).toMatchObject({ status: 'too_heavy', error: { code: 'too_heavy', estimateRows: 9_000_000 } })
  })

  it('denies a tile the running user cannot run, and a missing report', async () => {
    const tile = { id: 'tile_1', kind: 'report', reportId: REPORT_ID, x: 0, y: 0, w: 6, h: 4, mode: 'inline' } as DashboardTileInput
    loadScopedReportMock.mockResolvedValue(report(groupedRevenue))
    canRunReportMock.mockResolvedValue(false)
    expect(await runDashboardTile(tile, context(jest.fn()))).toMatchObject({ status: 'forbidden' })
    loadScopedReportMock.mockResolvedValue(null)
    expect(await runDashboardTile(tile, context(jest.fn()))).toMatchObject({ status: 'error', error: { code: 'REPORT_NOT_FOUND' } })
  })

  it('intersects field ACL with the viewer when running as another user', async () => {
    loadScopedReportMock.mockResolvedValue(report({ ...groupedRevenue, measures: [{ field: 'margin', aggregation: 'sum', alias: 'margin' }] }))
    const runner = jest.fn(async () => ok([{ margin: 1 }]))
    const tile = { id: 'tile_1', kind: 'report', reportId: REPORT_ID, x: 0, y: 0, w: 6, h: 4, mode: 'inline' } as DashboardTileInput
    const asBoss = context(runner, { runAccess: access('boss', ['reports.view', 'sales.margin.view']), viewerAccess: access('viewer', ['reports.view']) })
    expect(await runDashboardTile(tile, asBoss)).toMatchObject({ status: 'forbidden' })
    expect(runner).not.toHaveBeenCalled()
    const asSelf = context(runner)
    expect(await runDashboardTile(tile, asSelf)).toMatchObject({ status: 'ok' })
  })

  it('runs a record list with the id column and the dataset record link', async () => {
    const inputs: ExecutionInput[] = []
    const runner = jest.fn(async (input: ExecutionInput) => { inputs.push(input); return ok([{ id: 'o1', status: 'paid' }]) })
    const tile = {
      id: 'tile_r',
      kind: 'record_list',
      x: 0, y: 0, w: 4, h: 4,
      mode: 'inline',
      recordList: { datasetId: 'sales.orders', filters: [], columns: ['status'], sort: [{ field: 'placedAt', dir: 'desc' }], limit: 5 },
    } as DashboardTileInput
    const result = await runDashboardTile(tile, context(runner))
    expect(result).toMatchObject({ status: 'ok', recordList: { columns: ['status'], recordHref: '/backend/sales/orders/{id}' } })
    expect(inputs[0].definition).toMatchObject({ type: 'flat_list' })
    expect((inputs[0].definition as { fields: string[] }).fields).toEqual(expect.arrayContaining(['status', 'id']))
  })

  it('binds record list parameter filters against the dashboard parameters (never widens the list)', async () => {
    const inputs: ExecutionInput[] = []
    const runner = jest.fn(async (input: ExecutionInput) => { inputs.push(input); return ok([{ id: 'o1', status: 'paid' }]) })
    const tile = {
      id: 'tile_r',
      kind: 'record_list',
      x: 0, y: 0, w: 4, h: 4,
      mode: 'inline',
      recordList: { datasetId: 'sales.orders', filters: [{ kind: 'parameter', field: 'region', op: 'eq', parameter: 'k' }], columns: ['status'], sort: [], limit: 5 },
    } as DashboardTileInput
    const result = await runDashboardTile(tile, context(runner, { dashboardParams: { k: 'emea' }, dashboardParameterDefs: [{ key: 'k', kind: 'string' }] }))
    expect(result.status).toBe('ok')
    expect(bindDefinitionFilters(inputs[0], NOW)).toEqual([{ kind: 'literal', field: 'region', op: 'eq', value: 'emea' }])
  })

  it('refuses a record list parameter filter the dashboard does not declare', async () => {
    const runner = jest.fn()
    const tile = {
      id: 'tile_r',
      kind: 'record_list',
      x: 0, y: 0, w: 4, h: 4,
      mode: 'inline',
      recordList: { datasetId: 'sales.orders', filters: [{ kind: 'group', op: 'and', children: [{ kind: 'parameter', field: 'region', op: 'eq', parameter: 'missing' }] }], columns: ['status'], sort: [], limit: 5 },
    } as DashboardTileInput
    const result = await runDashboardTile(tile, context(runner, { dashboardParams: { missing: 'emea' } }))
    expect(result).toMatchObject({ status: 'error', error: { code: 'parameter_unbound' } })
    expect(runner).not.toHaveBeenCalled()
  })
})

describe('runDashboardTile: report timezone (BUILDER-12)', () => {
  const tile = { id: 'tile_1', kind: 'report', reportId: REPORT_ID, x: 0, y: 0, w: 6, h: 4, mode: 'inline' } as DashboardTileInput
  const byMonth = { ...groupedRevenue, groupBy: ['placedAt'], fields: ['placedAt'], granularity: { placedAt: 'month' } }

  it('runs the tile in the requested timezone', async () => {
    loadScopedReportMock.mockResolvedValue(report(groupedRevenue))
    const inputs: ExecutionInput[] = []
    const runner = jest.fn(async (input: ExecutionInput) => { inputs.push(input); return ok([]) })
    await runDashboardTile(tile, context(runner, { timezone: 'Europe/Warsaw' }))
    expect(inputs[0].timezone).toBe('Europe/Warsaw')
  })

  it('defaults to UTC', async () => {
    loadScopedReportMock.mockResolvedValue(report(groupedRevenue))
    const inputs: ExecutionInput[] = []
    const runner = jest.fn(async (input: ExecutionInput) => { inputs.push(input); return ok([]) })
    await runDashboardTile(tile, context(runner))
    expect(inputs[0].timezone).toBe('UTC')
  })

  it('does not serve a UTC materialisation of date buckets to another timezone', async () => {
    loadScopedReportMock.mockResolvedValue(report(byMonth, { materializationJson: { enabled: true } }))
    readMaterializedResultMock.mockResolvedValue({ hit: true, stale: false, result: { rows: [], total: 0, meta: {} } })
    const runner = jest.fn(async () => ok([]))
    const result = await runDashboardTile(tile, context(runner, { timezone: 'Europe/Warsaw' }))
    expect(readMaterializedResultMock).not.toHaveBeenCalled()
    expect(runner).toHaveBeenCalled()
    expect(result.materialized).toBe(false)
    const utc = await runDashboardTile(tile, context(jest.fn(), { timezone: 'UTC' }))
    expect(utc.materialized).toBe(true)
  })
})
