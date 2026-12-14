jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner', () => ({
  createAiApiOperationRunner: jest.fn(() => {
    throw new Error('runner factory must be stubbed in tests')
  }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback: string) => ({ 'customers.datasets.deals': 'Deals', 'customers.deals.stage': 'Stage' } as Record<string, string>)[key] ?? fallback,
  })),
}))

const mockAssertDefinitionSavable = jest.fn()
jest.mock('../commands/shared', () => ({
  assertDefinitionSavable: (...args: unknown[]) => mockAssertDefinitionSavable(...args),
}))

const mockResolveAccessForUser = jest.fn()
jest.mock('../lib/access', () => ({
  resolveAccessForUser: (...args: unknown[]) => mockResolveAccessForUser(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { aiTools, setReportsAiRunnerFactory, type ReportsToolContext } from '../ai-tools'
import { formatIssuesForModel, summarizeDefinition } from '../lib/ai-builder-tools'

const REPORT_ID = '11111111-1111-4111-8111-111111111111'
const REPORT_2 = '22222222-2222-4222-8222-222222222222'
const DASHBOARD_ID = '33333333-3333-4333-8333-333333333333'
const MY_FOLDER = '44444444-4444-4444-8444-444444444444'
const SHARED_FOLDER = '55555555-5555-4555-8555-555555555555'
const UPDATED_AT = '2026-12-11T10:00:00.000Z'

type RunRequest = { method: string; path: string; query?: Record<string, unknown>; body?: Record<string, unknown>; expectedUpdatedAt?: string | null }
type RunResponse = { success: boolean; statusCode: number; data?: unknown; error?: string; details?: unknown }

const em = { fork: () => em }
const container = { resolve: (name: string) => (name === 'em' ? em : undefined) } as unknown as ReportsToolContext['container']

function context(overrides: Partial<ReportsToolContext> = {}): ReportsToolContext {
  return {
    tenantId: 't1',
    organizationId: 'o1',
    userId: 'u1',
    container,
    userFeatures: ['reports.view', 'reports.author'],
    isSuperAdmin: false,
    ...overrides,
  }
}

function tool(name: string) {
  const found = aiTools.find((entry) => entry.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

const folders = [
  { id: MY_FOLDER, name: 'My Reports', kind: 'private', parentFolderId: null, permission: 'edit', ownedByViewer: true },
  { id: SHARED_FOLDER, name: 'Finance', kind: 'public', parentFolderId: null, permission: 'view', ownedByViewer: false },
]

const groupedDefinition = {
  type: 'grouped',
  groupBy: ['pipeline_stage'],
  measures: [{ field: 'id', aggregation: 'count' }, { field: 'value_amount', aggregation: 'sum' }],
  fields: [],
  filters: [{ kind: 'literal', field: 'status', op: 'eq', value: 'open' }],
  sort: [{ field: 'pipeline_stage', dir: 'defined' }],
}

/** Route the in-process API calls by `METHOD path`; unknown routes fail the test. */
function routeRunner(routes: Record<string, (request: RunRequest) => RunResponse>) {
  const run = jest.fn(async (request: RunRequest) => {
    const handler = routes[`${request.method} ${request.path}`]
    if (!handler) throw new Error(`unexpected call ${request.method} ${request.path}`)
    return handler(request)
  })
  setReportsAiRunnerFactory(() => ({ run: run as never }))
  return run
}

const ok = (data: unknown, statusCode = 200): RunResponse => ({ success: true, statusCode, data })

beforeEach(() => {
  mockAssertDefinitionSavable.mockReset().mockResolvedValue(undefined)
  mockResolveAccessForUser.mockReset().mockResolvedValue({ userId: 'u1', tenantId: 't1', organizationId: 'o1', userFeatures: new Set(['reports.*']), roleIds: new Set() })
})

afterEach(() => setReportsAiRunnerFactory(null))

describe('report builder AI tools — ACL', () => {
  it('declares reports.view for reads and reports.author for preview and every mutation', () => {
    expect(tool('reports.list_datasets').requiredFeatures).toEqual(['reports.view'])
    expect(tool('reports.list_reports').requiredFeatures).toEqual(['reports.view'])
    expect(tool('reports.preview_report').requiredFeatures).toEqual(['reports.view', 'reports.author'])
    for (const name of ['reports.create_report', 'reports.update_report', 'reports.create_dashboard', 'reports.add_dashboard_tile']) {
      expect(tool(name).requiredFeatures).toEqual(['reports.view', 'reports.author'])
      expect(tool(name).isMutation).toBe(true)
      expect(tool(name).loadBeforeRecord).toBeDefined()
    }
    expect(tool('reports.preview_report').isMutation).toBe(false)
  })

  it('preview_report refuses a caller without reports.author before any API call', async () => {
    const run = routeRunner({})
    await expect(
      tool('reports.preview_report').handler({ datasetId: 'customers.deals', definition: groupedDefinition }, context({ userFeatures: ['reports.view'] })),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 })
    expect(run).not.toHaveBeenCalled()
  })

  it('list_datasets refuses a caller without reports.view', async () => {
    routeRunner({})
    await expect(tool('reports.list_datasets').handler({}, context({ userFeatures: ['customers.view'] }))).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('create_report refuses to prepare a card without reports.author', async () => {
    const run = routeRunner({})
    await expect(
      tool('reports.create_report').loadBeforeRecord!({ name: 'X', datasetId: 'customers.deals', definition: groupedDefinition }, context({ userFeatures: ['reports.view'] })),
    ).rejects.toMatchObject({ code: 'forbidden' })
    expect(run).not.toHaveBeenCalled()
  })

  it('binds the tool into approval-preview contexts so the API runner can check route feature coverage', async () => {
    const seen: Array<ReportsToolContext['tool']> = []
    setReportsAiRunnerFactory((runnerCtx) => {
      seen.push(runnerCtx.tool)
      return { run: (async () => ok({ items: folders })) as never }
    })
    await expect(
      tool('reports.create_report').loadBeforeRecord!({ name: 'X', datasetId: 'customers.deals', definition: groupedDefinition, folderId: SHARED_FOLDER }, context()),
    ).rejects.toMatchObject({ code: 'folder_forbidden' })
    expect(seen[0]).toMatchObject({ name: 'reports.create_report', requiredFeatures: ['reports.view', 'reports.author'] })

    const runtimeTool = { name: 'reports.cancel_execution', requiredFeatures: ['reports.view'] }
    setReportsAiRunnerFactory((runnerCtx) => {
      seen.push(runnerCtx.tool)
      return { run: (async () => ok({ status: 'running' })) as never }
    })
    await tool('reports.cancel_execution').loadBeforeRecord!({ executionId: REPORT_ID }, context())
    await tool('reports.cancel_execution').handler({ executionId: REPORT_ID }, context({ tool: runtimeTool }))
    expect(seen[1]).toMatchObject({ name: 'reports.cancel_execution' })
    expect(seen[2]).toBe(runtimeTool)
  })

  it('accepts wildcard grants and super-admins', async () => {
    routeRunner({ 'GET /reports/datasets': () => ok({ items: [] }) })
    await expect(tool('reports.list_datasets').handler({}, context({ userFeatures: ['reports.*'] }))).resolves.toEqual({ total: 0, datasets: [] })
    await expect(tool('reports.list_datasets').handler({}, context({ userFeatures: ['*'] }))).resolves.toEqual({ total: 0, datasets: [] })
    await expect(tool('reports.list_datasets').handler({}, context({ userFeatures: [], isSuperAdmin: true }))).resolves.toEqual({ total: 0, datasets: [] })
  })
})

describe('report builder AI tools — reads', () => {
  it('list_datasets translates labels and filters by id or label', async () => {
    routeRunner({
      'GET /reports/datasets': () => ok({
        items: [
          { id: 'customers.deals', moduleId: 'customers', labelKey: 'customers.datasets.deals', fieldCount: 12 },
          { id: 'sales.orders', moduleId: 'sales', labelKey: 'sales.datasets.orders', fieldCount: 20 },
        ],
      }),
    })
    const result = await tool('reports.list_datasets').handler({ q: 'deal' }, context())
    expect(result).toEqual({ total: 1, datasets: [{ id: 'customers.deals', label: 'Deals', description: null, moduleId: 'customers', fieldCount: 12 }] })
  })

  it('list_reports returns folder names, permissions and links; reportId adds the definition', async () => {
    const run = routeRunner({
      'GET /reports/reports': () => ok({
        items: [{ id: REPORT_ID, name: 'Pipeline', type: 'grouped', datasetId: 'customers.deals', folderId: MY_FOLDER, permission: 'edit', definition: groupedDefinition, parameters: [], updatedAt: UPDATED_AT }],
        total: 1,
        page: 1,
        totalPages: 1,
      }),
      'GET /reports/folders': () => ok({ items: folders }),
    })
    const list = (await tool('reports.list_reports').handler({ q: 'pipe' }, context())) as { reports: Array<Record<string, unknown>> }
    expect(run.mock.calls[0][0]).toEqual({ method: 'GET', path: '/reports/reports', query: { pageSize: 50, page: 1, q: 'pipe' } })
    expect(list.reports[0]).toEqual({
      id: REPORT_ID,
      name: 'Pipeline',
      type: 'grouped',
      datasetId: 'customers.deals',
      folderId: MY_FOLDER,
      folderName: 'My Reports',
      permission: 'edit',
      updatedAt: UPDATED_AT,
      href: `/backend/reports/${REPORT_ID}`,
    })
    const one = (await tool('reports.list_reports').handler({ reportId: REPORT_ID }, context())) as { reports: Array<Record<string, unknown>> }
    expect(one.reports[0]).toMatchObject({ definition: groupedDefinition, parameters: [], description: null })
  })
})

describe('reports.preview_report', () => {
  it('returns zod issues as path: message lines without calling the route', async () => {
    const run = routeRunner({})
    const result = (await tool('reports.preview_report').handler(
      {
        datasetId: 'customers.deals',
        definition: { type: 'chart', chart: { type: 'funnel', xField: 'pipeline_stage', yFields: ['sum_value_amount', 'count_id'] }, groupBy: ['pipeline_stage'], measures: [{ field: 'value_amount', aggregation: 'sum' }], filters: [] },
      },
      context(),
    )) as { status: string; issues: Array<{ path: string; message: string }>; message: string }
    expect(run).not.toHaveBeenCalled()
    expect(result.status).toBe('invalid')
    expect(result.issues).toEqual(expect.arrayContaining([
      { path: 'definition.chart.yFields', message: 'funnel charts require exactly one yField' },
      expect.objectContaining({ path: 'definition.chart.yFields', message: expect.stringContaining("'count_id'") }),
    ]))
    expect(result.message).toMatch(/^Validation failed — definition\.chart\.yFields: .*Fix the listed fields and retry\.$/)
  })

  it('returns the save-time authoring / field ACL issue of the definition', async () => {
    mockAssertDefinitionSavable.mockRejectedValueOnce(new CrudHttpError(400, { error: "Field 'title' cannot be aggregated with sum", code: 'definition_invalid', path: 'measures.0' }))
    const run = routeRunner({})
    const result = (await tool('reports.preview_report').handler({ datasetId: 'customers.deals', definition: groupedDefinition }, context())) as Record<string, unknown>
    expect(run).not.toHaveBeenCalled()
    expect(mockResolveAccessForUser).toHaveBeenCalledWith(container, em, 'u1', { tenantId: 't1', organizationId: 'o1' })
    expect(result).toMatchObject({
      status: 'invalid',
      issues: [{ path: 'definition.measures.0', message: "Field 'title' cannot be aggregated with sum [definition_invalid]" }],
    })
  })

  it('runs a valid definition through the preview route with the 50-row cap and slims the columns', async () => {
    const rows = Array.from({ length: 3 }, (_, index) => ({ pipeline_stage: `s${index}`, count_id: index }))
    const run = routeRunner({
      'POST /reports/preview': () => ok({
        status: 'ok',
        rows,
        total: 3,
        meta: { mode: 'full', columns: [{ key: 'pipeline_stage', labelKey: 'customers.deals.stage', kind: 'enum' }, { key: 'count_id', kind: 'number', aggregation: 'count', sourceField: 'id' }] },
      }),
    })
    const result = await tool('reports.preview_report').handler({ datasetId: 'customers.deals', definition: groupedDefinition, params: { region: 'EU' } }, context())
    expect(run).toHaveBeenCalledWith({
      method: 'POST',
      path: '/reports/preview',
      body: { datasetId: 'customers.deals', definition: groupedDefinition, params: { region: 'EU' }, limit: 50 },
    })
    expect(result).toEqual({
      status: 'ok',
      sampled: false,
      columns: [
        { key: 'pipeline_stage', label: 'Stage', kind: 'enum' },
        { key: 'count_id', label: 'count_id', kind: 'number', aggregation: 'count', sourceField: 'id' },
      ],
      rows,
      total: 3,
      truncatedForModel: false,
    })
  })

  it('explains a route failure whose message the runner could not read', async () => {
    routeRunner({ 'POST /reports/preview': () => ({ success: false, statusCode: 400, error: 'Request failed' }) })
    const result = (await tool('reports.preview_report').handler({ datasetId: 'customers.deals', definition: groupedDefinition }, context())) as { status: string; message: string }
    expect(result.status).toBe('invalid')
    expect(result.message).toMatch(/required parameter/)
  })

  it('reports too_heavy with a hint', async () => {
    routeRunner({ 'POST /reports/preview': () => ok({ status: 'too_heavy', rows: [], meta: { reason: 'scan_rows', estimateRows: 5_000_000 } }) })
    expect(await tool('reports.preview_report').handler({ datasetId: 'customers.deals', definition: groupedDefinition }, context())).toMatchObject({
      status: 'too_heavy',
      reason: 'scan_rows',
      estimateRows: 5_000_000,
    })
  })
})

describe('reports.create_report', () => {
  const input = { name: 'Open pipeline', datasetId: 'customers.deals', definition: groupedDefinition }

  it('prepares an approval card with the definition summary in the caller\'s "My Reports"', async () => {
    routeRunner({
      'GET /reports/folders': () => ok({ items: folders }),
      'GET /reports/datasets': () => ok({ items: [{ id: 'customers.deals', labelKey: 'customers.datasets.deals' }] }),
    })
    const before = await tool('reports.create_report').loadBeforeRecord!(input, context())
    expect(before).toEqual({
      recordId: MY_FOLDER,
      entityType: 'reports.folder',
      recordVersion: null,
      before: {},
      after: {
        name: 'Open pipeline',
        folderId: MY_FOLDER,
        datasetId: 'customers.deals',
        type: 'grouped',
        definition: 'grouped · groupBy: pipeline_stage · measures: count(id), sum(value_amount) · filters: 1 · sort: pipeline_stage defined',
      },
      display: {
        fieldLabels: expect.objectContaining({ name: 'Name', folderId: 'Folder', definition: 'Definition' }),
        after: { folderId: 'My Reports', datasetId: 'Deals' },
      },
    })
    expect(mockAssertDefinitionSavable).toHaveBeenCalledWith('customers.deals', expect.objectContaining({ type: 'grouped' }), expect.any(Set), expect.objectContaining({ em }))
  })

  it('refuses a folder the caller can only view', async () => {
    routeRunner({ 'GET /reports/folders': () => ok({ items: folders }) })
    await expect(tool('reports.create_report').loadBeforeRecord!({ ...input, folderId: SHARED_FOLDER }, context())).rejects.toMatchObject({ code: 'folder_forbidden', status: 403 })
    await expect(tool('reports.create_report').handler({ ...input, folderId: SHARED_FOLDER }, context())).rejects.toMatchObject({ code: 'folder_forbidden' })
  })

  it('refuses an invalid definition before a card is shown', async () => {
    routeRunner({ 'GET /reports/folders': () => ok({ items: folders }) })
    await expect(
      tool('reports.create_report').loadBeforeRecord!({ ...input, definition: { type: 'grouped', groupBy: [], measures: [] } }, context()),
    ).rejects.toMatchObject({ code: 'validation_failed', message: expect.stringMatching(/^Validation failed — definition\.groupBy: /) })
  })

  it('saves through the reports CRUD route (reports.report.create) with the type of the definition', async () => {
    const run = routeRunner({
      'GET /reports/folders': () => ok({ items: folders }),
      'POST /reports/reports': () => ok({ id: REPORT_ID }, 201),
    })
    const result = await tool('reports.create_report').handler(input, context())
    expect(run).toHaveBeenCalledWith({
      method: 'POST',
      path: '/reports/reports',
      body: { folderId: MY_FOLDER, name: 'Open pipeline', type: 'grouped', datasetId: 'customers.deals', definition: groupedDefinition },
    })
    expect(result).toEqual({ reportId: REPORT_ID, name: 'Open pipeline', folderId: MY_FOLDER, folderName: 'My Reports', href: `/backend/reports/${REPORT_ID}` })
  })
})

describe('reports.update_report', () => {
  const current = { id: REPORT_ID, name: 'Pipeline', type: 'grouped', datasetId: 'customers.deals', folderId: MY_FOLDER, permission: 'edit', definition: groupedDefinition, parameters: [], updatedAt: UPDATED_AT }
  const chartDefinition = {
    type: 'chart',
    chart: { type: 'funnel', xField: 'pipeline_stage', yFields: ['sum_value_amount'] },
    groupBy: ['pipeline_stage'],
    measures: [{ field: 'value_amount', aggregation: 'sum' }],
    filters: [],
  }

  it('previews before / after with the record version for the stale check', async () => {
    routeRunner({ 'GET /reports/reports': () => ok({ items: [current] }) })
    const before = await tool('reports.update_report').loadBeforeRecord!({ reportId: REPORT_ID, updatedAt: UPDATED_AT, name: 'Pipeline funnel', definition: chartDefinition }, context())
    expect(before).toMatchObject({
      recordId: REPORT_ID,
      entityType: 'reports.report',
      recordVersion: UPDATED_AT,
      before: { name: 'Pipeline', type: 'grouped' },
      after: { name: 'Pipeline funnel', type: 'chart', definition: 'chart · chart: funnel x=pipeline_stage y=sum_value_amount · groupBy: pipeline_stage · measures: sum(value_amount)' },
    })
  })

  it('locks on the version the change is based on, so a stale read cannot pass the confirm-time recheck', async () => {
    routeRunner({ 'GET /reports/reports': () => ok({ items: [{ ...current, updatedAt: '2026-12-11T11:00:00.000Z' }] }) })
    const before = await tool('reports.update_report').loadBeforeRecord!({ reportId: REPORT_ID, updatedAt: UPDATED_AT, name: 'Renamed' }, context())
    expect(before).toMatchObject({ recordVersion: UPDATED_AT, before: { name: 'Pipeline' }, after: { name: 'Renamed' } })
  })

  it('rejects an updatedAt that is not a timestamp at input validation', () => {
    expect(tool('reports.update_report').inputSchema.safeParse({ reportId: REPORT_ID, updatedAt: 'v3', name: 'X' }).success).toBe(false)
  })

  it('refuses a report the caller can only view', async () => {
    routeRunner({ 'GET /reports/reports': () => ok({ items: [{ ...current, permission: 'view' }] }) })
    await expect(tool('reports.update_report').loadBeforeRecord!({ reportId: REPORT_ID, updatedAt: UPDATED_AT, name: 'X' }, context())).rejects.toMatchObject({ code: 'report_forbidden' })
  })

  it('writes with the approved version as the optimistic lock and returns the new updatedAt', async () => {
    const run = routeRunner({
      'PUT /reports/reports': () => ok({ ok: true }),
      'GET /reports/reports': () => ok({ items: [{ ...current, name: 'Renamed', updatedAt: '2026-12-11T12:00:00.000Z' }] }),
    })
    const approved = '2026-12-11T10:00:00.000Z'
    const result = await tool('reports.update_report').handler(
      { reportId: REPORT_ID, updatedAt: UPDATED_AT, name: 'Renamed' },
      context({ expectedRecordVersions: { [REPORT_ID]: approved } }),
    )
    expect(run.mock.calls[0][0]).toEqual({ method: 'PUT', path: '/reports/reports', body: { id: REPORT_ID, name: 'Renamed' }, expectedUpdatedAt: approved })
    expect(result).toEqual({ reportId: REPORT_ID, name: 'Renamed', updatedAt: '2026-12-11T12:00:00.000Z', href: `/backend/reports/${REPORT_ID}` })
  })

  it('turns a 409 from the route into a clear conflict error', async () => {
    routeRunner({
      'PUT /reports/reports': () => ({ success: false, statusCode: 409, error: 'Record changed', details: { code: 'optimistic_lock_conflict', currentUpdatedAt: '2026-12-11T13:00:00.000Z' } }),
    })
    await expect(tool('reports.update_report').handler({ reportId: REPORT_ID, updatedAt: UPDATED_AT, name: 'Renamed' }, context())).rejects.toMatchObject({
      code: 'optimistic_lock_conflict',
      message: expect.stringMatching(/changed by someone else .*2026-12-11T13:00:00\.000Z.*reports\.list_reports/),
    })
  })

  it('requires at least one change', async () => {
    routeRunner({})
    await expect(tool('reports.update_report').handler({ reportId: REPORT_ID, updatedAt: UPDATED_AT }, context())).rejects.toThrow(/at least one/)
  })
})

describe('dashboard tools', () => {
  const reports = [
    { id: REPORT_ID, name: 'Pipeline', type: 'grouped', datasetId: 'customers.deals', folderId: MY_FOLDER, permission: 'view' },
    { id: REPORT_2, name: 'Funnel', type: 'chart', datasetId: 'customers.deals', folderId: MY_FOLDER, permission: 'view' },
  ]
  const reportRoute = (request: RunRequest) => ok({ items: reports.filter((report) => report.id === request.query?.id) })

  it('create_dashboard lays four report tiles out as a 2 × 2 grid and saves through reports.dashboard.create', async () => {
    const run = routeRunner({
      'GET /reports/folders': () => ok({ items: folders }),
      'GET /reports/reports': reportRoute,
      'POST /reports/dashboards': () => ok({ id: DASHBOARD_ID }, 201),
    })
    const tiles = [{ reportId: REPORT_ID }, { reportId: REPORT_2 }, { reportId: REPORT_ID, title: 'Again' }, { kind: 'text' as const, markdown: '# Notes', w: 6, h: 4 }]
    const result = (await tool('reports.create_dashboard').handler({ name: 'Company', tiles }, context())) as { tiles: Array<Record<string, number | string>> }
    const post = run.mock.calls.find(([request]) => request.method === 'POST')![0]
    const layout = post.body!.layout as { tiles: Array<Record<string, unknown>> }
    expect(layout.tiles.map((tile) => [tile.id, tile.x, tile.y, tile.w, tile.h])).toEqual([
      ['tile_1', 0, 0, 6, 4],
      ['tile_2', 6, 0, 6, 4],
      ['tile_3', 0, 4, 6, 4],
      ['tile_4', 6, 4, 6, 4],
    ])
    expect(layout.tiles[0]).toMatchObject({ kind: 'report', reportId: REPORT_ID, title: 'Pipeline', mode: 'inline' })
    expect(layout.tiles[2]).toMatchObject({ title: 'Again' })
    expect(layout.tiles[3]).toMatchObject({ kind: 'text', text: { markdown: '# Notes' } })
    expect(post.body).toMatchObject({ folderId: MY_FOLDER, name: 'Company' })
    expect(result.tiles).toHaveLength(4)
  })

  it('create_dashboard refuses a tile report the caller cannot open', async () => {
    routeRunner({ 'GET /reports/folders': () => ok({ items: folders }), 'GET /reports/reports': () => ok({ items: [] }) })
    await expect(tool('reports.create_dashboard').loadBeforeRecord!({ name: 'X', tiles: [{ reportId: REPORT_ID }] }, context())).rejects.toMatchObject({ code: 'tile_report_forbidden' })
  })

  const dashboard = {
    id: DASHBOARD_ID,
    name: 'Sales',
    folderId: MY_FOLDER,
    permission: 'edit',
    updatedAt: UPDATED_AT,
    layout: { grid: { cols: 12, rowHeight: 80, gap: 8 }, tiles: [{ id: 'tile_1', kind: 'report', reportId: REPORT_ID, x: 0, y: 0, w: 6, h: 4, mode: 'inline' }] },
  }

  it('add_dashboard_tile previews the tile at the first free slot with the dashboard version', async () => {
    routeRunner({ 'GET /reports/dashboards': () => ok({ items: [dashboard] }), 'GET /reports/reports': reportRoute })
    const before = await tool('reports.add_dashboard_tile').loadBeforeRecord!({ dashboardId: DASHBOARD_ID, updatedAt: UPDATED_AT, tile: { reportId: REPORT_2 } }, context())
    expect(before).toMatchObject({
      recordId: DASHBOARD_ID,
      entityType: 'reports.dashboard',
      recordVersion: UPDATED_AT,
      before: { tiles: 1, newTile: null },
      after: { tiles: 2, newTile: 'report "Funnel" at (6, 0) 6×4' },
    })
  })

  it('add_dashboard_tile appends the tile and writes with the optimistic lock', async () => {
    const run = routeRunner({
      'GET /reports/dashboards': () => ok({ items: [dashboard] }),
      'GET /reports/reports': reportRoute,
      'PUT /reports/dashboards': () => ok({ ok: true }),
    })
    const result = await tool('reports.add_dashboard_tile').handler(
      { dashboardId: DASHBOARD_ID, tile: { kind: 'metric', reportId: REPORT_2, measure: 'sum_value_amount' } },
      context({ expectedRecordVersions: { [DASHBOARD_ID]: UPDATED_AT } }),
    )
    const put = run.mock.calls.find(([request]) => request.method === 'PUT')![0]
    expect(put.expectedUpdatedAt).toBe(UPDATED_AT)
    const tiles = (put.body!.layout as { tiles: Array<Record<string, unknown>> }).tiles
    expect(tiles).toHaveLength(2)
    expect(tiles[1]).toMatchObject({ id: 'tile_2', kind: 'metric', reportId: REPORT_2, x: 6, y: 0, w: 3, h: 2, metric: { measure: 'sum_value_amount', comparison: 'none' } })
    expect(result).toEqual({
      dashboardId: DASHBOARD_ID,
      tile: { id: 'tile_2', kind: 'metric', x: 6, y: 0, w: 3, h: 2, title: 'Funnel' },
      href: `/backend/reports/dashboards/${DASHBOARD_ID}`,
    })
  })

  it('add_dashboard_tile locks on the read version and surfaces a view-only dashboard and a conflict', async () => {
    routeRunner({ 'GET /reports/dashboards': () => ok({ items: [{ ...dashboard, updatedAt: '2026-12-11T11:00:00.000Z' }] }), 'GET /reports/reports': reportRoute })
    expect(
      await tool('reports.add_dashboard_tile').loadBeforeRecord!({ dashboardId: DASHBOARD_ID, updatedAt: UPDATED_AT, tile: { reportId: REPORT_2 } }, context()),
    ).toMatchObject({ recordVersion: UPDATED_AT })
    expect(
      await tool('reports.add_dashboard_tile').loadBeforeRecord!({ dashboardId: DASHBOARD_ID, tile: { reportId: REPORT_2 } }, context()),
    ).toMatchObject({ recordVersion: '2026-12-11T11:00:00.000Z' })

    routeRunner({ 'GET /reports/dashboards': () => ok({ items: [{ ...dashboard, permission: 'view' }] }) })
    await expect(
      tool('reports.add_dashboard_tile').loadBeforeRecord!({ dashboardId: DASHBOARD_ID, tile: { reportId: REPORT_2 } }, context()),
    ).rejects.toMatchObject({ code: 'dashboard_forbidden' })

    routeRunner({
      'GET /reports/dashboards': () => ok({ items: [dashboard] }),
      'GET /reports/reports': reportRoute,
      'PUT /reports/dashboards': () => ({ success: false, statusCode: 409, error: 'Record changed', details: { code: 'optimistic_lock_conflict', currentUpdatedAt: '2026-12-11T12:00:00.000Z' } }),
    })
    await expect(
      tool('reports.add_dashboard_tile').handler({ dashboardId: DASHBOARD_ID, tile: { reportId: REPORT_2 } }, context()),
    ).rejects.toMatchObject({ code: 'optimistic_lock_conflict', message: expect.stringContaining('reports.list_dashboards') })
  })

  it('rejects a metric tile without a measure at input validation', () => {
    const parsed = tool('reports.add_dashboard_tile').inputSchema.safeParse({ dashboardId: DASHBOARD_ID, tile: { kind: 'metric', reportId: REPORT_2 } })
    expect(parsed.success).toBe(false)
  })
})

describe('definition summary and issue formatting', () => {
  it('summarises the landed definition features', () => {
    expect(summarizeDefinition({
      type: 'chart',
      chart: { type: 'bar', xField: 'placed_at', yFields: ['count_id'], seriesField: 'status', stacked: true },
      groupBy: ['placed_at', 'status'],
      granularity: { placed_at: 'week' },
      measures: [{ field: 'id', aggregation: 'count' }],
      filters: [{ kind: 'relative_date', field: 'placed_at', op: 'within', anchor: 'today', offset: -12, unit: 'week' }],
      limit: 100,
    })).toBe('chart · chart: bar x=placed_at y=count_id, stackBy=status, stacked · groupBy: placed_at (week), status · measures: count(id) · filters: 1 · limit: 100')
    expect(summarizeDefinition({
      type: 'grouped',
      groupBy: ['owner', 'pipeline_stage'],
      measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'total' }],
      fields: ['title', 'value_amount'],
      subtotalsOnly: true,
      summaryFormulas: [{ alias: 'weighted', expr: 'total * 0.5', kind: 'money' }],
      filters: [],
      sort: [{ field: 'total', dir: 'desc' }],
      limit: 10,
      otherBucket: true,
    })).toBe('grouped · groupBy: owner, pipeline_stage · measures: sum(value_amount) as total · details: title, value_amount · subtotalsOnly · sort: total desc · limit: 10 + Other · computed: summary weighted')
  })

  it('formats issues as fix instructions and caps the list', () => {
    const issues = Array.from({ length: 22 }, (_, index) => ({ path: `definition.fields.${index}`, message: 'unknown field' }))
    const message = formatIssuesForModel(issues)
    expect(message.startsWith('Validation failed — definition.fields.0: unknown field; ')).toBe(true)
    expect(message).toContain('…and 2 more')
    expect(message.endsWith('Fix the listed fields and retry.')).toBe(true)
  })
})
