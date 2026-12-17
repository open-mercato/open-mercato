jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/ai-api-operation-runner', () => ({
  createAiApiOperationRunner: jest.fn(() => {
    throw new Error('runner factory must be stubbed in tests')
  }),
}))

import { aiTools, AI_RESULT_ROW_LIMIT, setReportsAiRunnerFactory, type ReportsToolContext } from '../ai-tools'

const REPORT_ID = '11111111-1111-4111-8111-111111111111'
const EXECUTION_ID = '22222222-2222-4222-8222-222222222222'
const DASHBOARD_ID = '33333333-3333-4333-8333-333333333333'
const VIEW_AS_ID = '44444444-4444-4444-8444-444444444444'

const ctx = {
  tenantId: 't1',
  organizationId: 'o1',
  userId: 'u1',
  container: {} as ReportsToolContext['container'],
  userFeatures: ['reports.view'],
  isSuperAdmin: false,
} satisfies ReportsToolContext

function tool(name: string) {
  const found = aiTools.find((entry) => entry.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

function stubRunner(responses: Array<{ success: boolean; statusCode: number; data?: unknown; error?: string; details?: unknown }>) {
  const run = jest.fn()
  for (const response of responses) run.mockResolvedValueOnce(response)
  setReportsAiRunnerFactory(() => ({ run }))
  return run
}

afterEach(() => setReportsAiRunnerFactory(null))

describe('reports AI tools', () => {
  it('declares run/get/export/cancel and the dashboard tools with read features; cancel and create_record_embed are mutations', () => {
    expect(aiTools.map((entry) => entry.name)).toEqual([
      'reports.run_report',
      'reports.get_execution',
      'reports.export_report',
      'reports.export_dashboard',
      'reports.cancel_execution',
      'reports.list_dashboards',
      'reports.run_dashboard_tile',
      'reports.list_record_embeds',
      'reports.create_record_embed',
      'reports.describe_dataset',
      'reports.list_snapshots',
      'reports.create_alert',
      'reports.list_datasets',
      'reports.list_reports',
      'reports.preview_report',
      'reports.create_report',
      'reports.update_report',
      'reports.create_dashboard',
      'reports.add_dashboard_tile',
    ])
    expect(tool('reports.export_report').requiredFeatures).toEqual(['reports.view', 'reports.export'])
    expect(tool('reports.export_dashboard').requiredFeatures).toEqual(['reports.view', 'reports.export'])
    expect(aiTools.every((entry) => entry.requiredFeatures?.includes('reports.view'))).toBe(true)
    expect(aiTools.filter((entry) => entry.isMutation).map((entry) => entry.name)).toEqual([
      'reports.cancel_execution',
      'reports.create_record_embed',
      'reports.create_alert',
      'reports.create_report',
      'reports.update_report',
      'reports.create_dashboard',
      'reports.add_dashboard_tile',
    ])
    expect(tool('reports.create_record_embed').requiredFeatures).toEqual(['reports.view', 'reports.embed.manage'])
    expect(tool('reports.cancel_execution').loadBeforeRecord).toBeDefined()
  })

  it('run_report runs in the run tier and caps rows for the model', async () => {
    const rows = Array.from({ length: AI_RESULT_ROW_LIMIT + 5 }, (_, index) => ({ n: index }))
    const run = stubRunner([{ success: true, statusCode: 200, data: { mode: 'sync', rows, total: 1000, meta: { asOf: '2026-12-03T10:00:00.000Z', totalIsFloor: true } } }])
    const result = (await tool('reports.run_report').handler({ reportId: REPORT_ID, params: { region: 'EU' } }, ctx)) as Record<string, unknown>
    expect(run).toHaveBeenCalledWith({
      method: 'POST',
      path: `/reports/reports/${REPORT_ID}/run`,
      body: { mode: 'sync', tier: 'run', params: { region: 'EU' } },
    })
    expect(result).toMatchObject({ status: 'completed', total: 1000, truncatedForModel: true, totalIsFloor: true, asOf: '2026-12-03T10:00:00.000Z' })
    expect((result.rows as unknown[]).length).toBe(AI_RESULT_ROW_LIMIT)
  })

  it('run_report returns the execution id when the run escalates', async () => {
    stubRunner([{ success: true, statusCode: 202, data: { mode: 'async', status: 'escalated', executionId: EXECUTION_ID, progressJobId: 'p1', reason: 'scan_rows' } }])
    const result = await tool('reports.run_report').handler({ reportId: REPORT_ID, background: false }, ctx)
    expect(result).toEqual({ status: 'running', executionId: EXECUTION_ID, progressJobId: 'p1', reason: 'scan_rows' })
  })

  it('run_report surfaces API errors with their code', async () => {
    stubRunner([{ success: false, statusCode: 429, error: 'busy', details: { error: { code: 'reports_busy' } } }])
    await expect(tool('reports.run_report').handler({ reportId: REPORT_ID }, ctx)).rejects.toMatchObject({ message: 'busy', code: 'reports_busy', status: 429 })
  })

  it('get_execution returns status only until completed, then the first page', async () => {
    stubRunner([{ success: true, statusCode: 200, data: { id: EXECUTION_ID, reportId: REPORT_ID, status: 'running' } }])
    expect(await tool('reports.get_execution').handler({ executionId: EXECUTION_ID }, ctx)).toMatchObject({ status: 'running', reportId: REPORT_ID })

    const run = stubRunner([
      { success: true, statusCode: 200, data: { id: EXECUTION_ID, reportId: REPORT_ID, status: 'completed', rowCount: 2 } },
      { success: true, statusCode: 200, data: { rows: [{ a: 1 }, { a: 2 }], total: 2 } },
    ])
    const done = await tool('reports.get_execution').handler({ executionId: EXECUTION_ID }, ctx)
    expect(run.mock.calls[1][0]).toEqual({ method: 'GET', path: `/reports/executions/${EXECUTION_ID}/result`, query: { pageSize: AI_RESULT_ROW_LIMIT } })
    expect(done).toMatchObject({ status: 'completed', rows: [{ a: 1 }, { a: 2 }], total: 2, truncatedForModel: false })
  })

  it('cancel_execution previews the execution and calls the guarded cancel route', async () => {
    stubRunner([{ success: true, statusCode: 200, data: { status: 'running', reportId: REPORT_ID } }])
    const before = await tool('reports.cancel_execution').loadBeforeRecord!({ executionId: EXECUTION_ID }, ctx)
    expect(before).toEqual({ recordId: EXECUTION_ID, entityType: 'reports.execution', recordVersion: null, before: { status: 'running', reportId: REPORT_ID } })

    const run = stubRunner([{ success: true, statusCode: 200, data: { id: EXECUTION_ID, status: 'cancelled' } }])
    expect(await tool('reports.cancel_execution').handler({ executionId: EXECUTION_ID }, ctx)).toEqual({ executionId: EXECUTION_ID, status: 'cancelled' })
    expect(run).toHaveBeenCalledWith({ method: 'POST', path: `/reports/executions/${EXECUTION_ID}/cancel` })
  })

  it('export_report starts a background export and returns the execution id', async () => {
    const run = stubRunner([{ success: true, statusCode: 202, data: { mode: 'async', format: 'pdf', executionId: EXECUTION_ID, progressJobId: 'p1' } }])
    const result = await tool('reports.export_report').handler({ reportId: REPORT_ID, format: 'pdf', params: { region: 'EU' } }, ctx)
    expect(run).toHaveBeenCalledWith({
      method: 'POST',
      path: `/reports/reports/${REPORT_ID}/export`,
      body: { format: 'pdf', mode: 'async', params: { region: 'EU' } },
    })
    expect(result).toEqual({ status: 'running', executionId: EXECUTION_ID, progressJobId: 'p1', format: 'pdf' })
    await expect(tool('reports.export_report').handler({ reportId: REPORT_ID, format: 'docx' }, ctx)).rejects.toThrow()
  })

  it('export_dashboard starts a background PDF export with params, filters, view-as and time zone', async () => {
    const run = stubRunner([{ success: true, statusCode: 202, data: { mode: 'async', format: 'pdf', executionId: EXECUTION_ID, progressJobId: 'p1' } }])
    const result = await tool('reports.export_dashboard').handler(
      { dashboardId: DASHBOARD_ID, params: { region: 'EU' }, filters: { status: ['open'] }, viewAsUserId: VIEW_AS_ID, timeZone: 'Europe/Warsaw' },
      ctx,
    )
    expect(run).toHaveBeenCalledWith({
      method: 'POST',
      path: `/reports/dashboards/${DASHBOARD_ID}/export`,
      body: { format: 'pdf', params: { region: 'EU' }, filters: { status: ['open'] }, viewAsUserId: VIEW_AS_ID, timeZone: 'Europe/Warsaw' },
    })
    expect(result).toEqual({
      status: 'running',
      executionId: EXECUTION_ID,
      progressJobId: 'p1',
      format: 'pdf',
      poll: { tool: 'reports.get_execution', input: { executionId: EXECUTION_ID } },
    })
  })

  it('export_dashboard sends only the format and empty selections by default, and surfaces API errors', async () => {
    const run = stubRunner([{ success: true, statusCode: 202, data: { executionId: EXECUTION_ID } }])
    await tool('reports.export_dashboard').handler({ dashboardId: DASHBOARD_ID }, ctx)
    expect(run.mock.calls[0][0]).toEqual({ method: 'POST', path: `/reports/dashboards/${DASHBOARD_ID}/export`, body: { format: 'pdf', params: {}, filters: {} } })

    stubRunner([{ success: false, statusCode: 403, error: 'You do not have access to this dashboard', details: { error: { code: 'REPORT_FOLDER_FORBIDDEN' } } }])
    await expect(tool('reports.export_dashboard').handler({ dashboardId: DASHBOARD_ID }, ctx)).rejects.toMatchObject({ code: 'REPORT_FOLDER_FORBIDDEN', status: 403 })
    await expect(tool('reports.export_dashboard').handler({ dashboardId: 'not-a-uuid' }, ctx)).rejects.toThrow()
    await expect(tool('reports.export_dashboard').handler({ dashboardId: DASHBOARD_ID, viewAsUserId: 'someone' }, ctx)).rejects.toThrow()
  })

  it('get_execution returns the download URL of a finished export without reading rows', async () => {
    const run = stubRunner([{ success: true, statusCode: 200, data: { id: EXECUTION_ID, reportId: REPORT_ID, status: 'completed', format: 'xlsx', downloadUrl: `/api/reports/executions/${EXECUTION_ID}/download` } }])
    const result = (await tool('reports.get_execution').handler({ executionId: EXECUTION_ID }, ctx)) as Record<string, unknown>
    expect(run).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ status: 'completed', format: 'xlsx', downloadUrl: `/api/reports/executions/${EXECUTION_ID}/download` })
    expect(result.rows).toBeUndefined()
  })

  it('requires a tenant and validates ids', async () => {
    await expect(tool('reports.run_report').handler({ reportId: REPORT_ID }, { ...ctx, tenantId: null })).rejects.toThrow('Tenant context')
    await expect(tool('reports.get_execution').handler({ executionId: 'nope' }, ctx)).rejects.toThrow()
  })

  it('list_dashboards summarises tiles, filters and the run-as mode', async () => {
    const run = stubRunner([{
      success: true,
      statusCode: 200,
      data: {
        total: 1,
        items: [{
          id: 'd1',
          name: 'Pipeline',
          permission: 'view',
          runAsMode: 'specified_user',
          layout: { tiles: [{ id: 'tile_1', kind: 'metric', title: 'Revenue', reportId: REPORT_ID }, { id: 'tile_2' }] },
          filters: { filters: [{ id: 'f1', label: 'Region', mode: 'multi' }] },
        }],
      },
    }])
    const result = (await tool('reports.list_dashboards').handler({ q: 'pipe' }, ctx)) as { dashboards: Array<Record<string, unknown>> }
    expect(run).toHaveBeenCalledWith({ method: 'GET', path: '/reports/dashboards', query: { pageSize: '50', q: 'pipe' } })
    expect(result.dashboards[0]).toMatchObject({
      id: 'd1',
      runAsMode: 'specified_user',
      tiles: [{ id: 'tile_1', kind: 'metric', title: 'Revenue', reportId: REPORT_ID }, { id: 'tile_2', kind: 'report', title: null, reportId: null }],
      filters: [{ id: 'f1', label: 'Region', mode: 'multi' }],
    })
  })

  it('run_dashboard_tile runs one tile in the run tier and caps rows for the model', async () => {
    const rows = Array.from({ length: AI_RESULT_ROW_LIMIT + 3 }, (_, index) => ({ n: index }))
    const run = stubRunner([{ success: true, statusCode: 200, data: { status: 'ok', kind: 'report', rows, total: 80, filters: { applied: ['f1'], ignored: [] } } }])
    const result = (await tool('reports.run_dashboard_tile').handler({ dashboardId: REPORT_ID, tileId: 'tile_1', filters: { f1: ['EU'] } }, ctx)) as Record<string, unknown>
    expect(run).toHaveBeenCalledWith({
      method: 'POST',
      path: `/reports/dashboards/${REPORT_ID}/tiles/tile_1/run`,
      body: { tier: 'run', params: {}, filters: { f1: ['EU'] } },
    })
    expect(result).toMatchObject({ status: 'ok', kind: 'report', total: 80, truncatedForModel: true, filters: { applied: ['f1'], ignored: [] } })
    expect((result.rows as unknown[]).length).toBe(AI_RESULT_ROW_LIMIT)
  })

  it('run_dashboard_tile surfaces API failures', async () => {
    stubRunner([{ success: false, statusCode: 404, error: 'Tile not found' }])
    await expect(tool('reports.run_dashboard_tile').handler({ dashboardId: REPORT_ID, tileId: 'nope' }, ctx)).rejects.toThrow()
  })

  it('list_record_embeds returns hosts and embeds in one summary', async () => {
    const run = jest.fn()
      .mockResolvedValueOnce({ success: true, statusCode: 200, data: { items: [{ spotId: 'detail:customers.company:after-header', hostEntityId: 'customers.company', label: 'Company', placements: { bottom: 'detail:customers.company:footer' }, fields: [{ path: 'company.id', label: 'Company ID', kind: 'id' }], allowsCustomFields: true }] } })
      .mockResolvedValueOnce({ success: true, statusCode: 200, data: { total: 1, items: [{ id: 'e1', hostSpotId: 'detail:customers.company:after-header', hostEntityId: 'customers.company', artifactType: 'report', artifactId: REPORT_ID, paramBindings: { companyId: { source: 'record-field', recordField: 'company.id' } }, placement: 'bottom', size: 'compact' }] } })
    setReportsAiRunnerFactory(() => ({ run }))
    const result = (await tool('reports.list_record_embeds').handler({ spot: 'detail:customers.company:after-header' }, ctx)) as Record<string, unknown>
    expect(run).toHaveBeenNthCalledWith(1, { method: 'GET', path: '/reports/embeds/hosts' })
    expect(run).toHaveBeenNthCalledWith(2, { method: 'GET', path: '/reports/embeds', query: { pageSize: '100', spot: 'detail:customers.company:after-header' } })
    expect(result).toMatchObject({
      hosts: [{ spotId: 'detail:customers.company:after-header', placements: ['bottom'], allowsCustomFields: true }],
      total: 1,
      embeds: [{ id: 'e1', placement: 'bottom', size: 'compact', collapsed: false, enabled: true, visibility: null }],
    })
  })

  it('create_record_embed posts the embed through the embeds route', async () => {
    const run = stubRunner([{ success: true, statusCode: 201, data: { id: 'e9', collapsed: true, unindexedFields: ['customer_id'] } }])
    const result = await tool('reports.create_record_embed').handler({
      hostSpotId: 'detail:customers.company:after-header',
      artifactType: 'report',
      artifactId: REPORT_ID,
      paramBindings: { companyId: { source: 'record-field', recordField: 'company.id' } },
      placement: 'bottom',
      requiredFeatures: ['sales.view'],
    }, ctx)
    expect(run).toHaveBeenCalledWith({
      method: 'POST',
      path: '/reports/embeds',
      body: {
        hostSpotId: 'detail:customers.company:after-header',
        artifactType: 'report',
        artifactId: REPORT_ID,
        paramBindings: { companyId: { source: 'record-field', recordField: 'company.id' } },
        displayTitle: null,
        placement: 'bottom',
        size: 'normal',
        visibility: { requiredFeatures: ['sales.view'] },
      },
    })
    expect(result).toEqual({ embedId: 'e9', collapsed: true, unindexedFields: ['customer_id'] })
  })

  it('describe_dataset slims the dataset for authoring and drops unavailable / one-to-many joins', async () => {
    const run = stubRunner([
      {
        success: true,
        statusCode: 200,
        data: {
          id: 'customers.entities',
          aggregatable: true,
          fields: [{ key: 'display_name', labelKey: 'x', kind: 'text', groupable: true }, { key: 'email', kind: 'text', encrypted: true, groupable: false }],
          joins: [
            { id: 'owner', dataset: 'auth.users', cardinality: 'many-to-one', available: true, fields: [{ key: 'name', kind: 'text' }] },
            { id: 'gone', dataset: 'x.y', cardinality: 'many-to-one', available: false, fields: [] },
            { id: 'lines', dataset: 'a.b', cardinality: 'one-to-many', fields: [] },
          ],
          relations: [{ id: 'company_deals', dataset: 'customers.deals', labelKey: 'x', fields: [{ key: 'status', kind: 'enum' }] }],
          formulaFunctions: ['IF', 'ROUND'],
        },
      },
    ])
    const tool = aiTools.find((entry) => entry.name === 'reports.describe_dataset')!
    expect(tool.requiredFeatures).toEqual(['reports.view', 'reports.author'])
    const result = await tool.handler({ datasetId: 'customers.entities' }, ctx)
    expect(run).toHaveBeenCalledWith({ method: 'GET', path: '/reports/datasets/customers.entities' })
    expect(result).toEqual({
      id: 'customers.entities',
      aggregatable: true,
      fields: [{ key: 'display_name', kind: 'text' }, { key: 'email', kind: 'text', groupable: false, encrypted: true }],
      joins: [{ id: 'owner', dataset: 'auth.users', fields: [{ key: 'name', kind: 'text' }] }],
      relations: [{ id: 'company_deals', dataset: 'customers.deals', fields: [{ key: 'status', kind: 'enum' }] }],
      formulaFunctions: ['IF', 'ROUND'],
    })
    await expect(tool.handler({ datasetId: 'bad id; drop' }, ctx)).rejects.toThrow()
  })

  it('list_snapshots exposes the snapshot dataset ids for trend authoring', async () => {
    const run = stubRunner([{
      success: true,
      statusCode: 200,
      data: {
        items: [{ id: 's1', datasetId: 'reports.snapshot_abc', reportId: REPORT_ID, reportName: 'Pipeline', name: 'Weekly', cadence: 'weekly:mon@09:00', timezone: 'UTC', retentionDays: 730, enabled: true, lastRunAt: '2026-12-01T09:00:00.000Z', lastRowCount: 4 }],
        total: 1,
      },
    }])
    const result = (await tool('reports.list_snapshots').handler({ reportId: REPORT_ID }, ctx)) as { total: number; snapshots: Array<Record<string, unknown>> }
    expect(run).toHaveBeenCalledWith({ method: 'GET', path: '/reports/snapshots', query: { pageSize: '100', reportId: REPORT_ID } })
    expect(result.total).toBe(1)
    expect(result.snapshots[0]).toMatchObject({ datasetId: 'reports.snapshot_abc', lastCaptureAt: '2026-12-01T09:00:00.000Z', lastRowCount: 4, nextCaptureAt: null })
    expect(tool('reports.list_snapshots').requiredFeatures).toEqual(['reports.view', 'reports.schedule'])
  })

  it('create_alert posts a conditional schedule, defaulting the recipient to the caller', async () => {
    const run = stubRunner([{ success: true, statusCode: 201, data: { id: 'sch_1' } }])
    const condition = { measure: 'sum_total', op: '<', value: 10000 }
    const result = await tool('reports.create_alert').handler({ reportId: REPORT_ID, name: 'Low revenue', cadence: 'daily@08:00', timezone: 'UTC', condition }, ctx)
    expect(run).toHaveBeenCalledWith({
      method: 'POST',
      path: '/reports/schedules',
      body: { reportId: REPORT_ID, name: 'Low revenue', cadence: 'daily@08:00', timezone: 'UTC', recipients: [{ type: 'user', userId: 'u1' }], formats: ['csv'], condition },
    })
    expect(result).toEqual({ scheduleId: 'sch_1', recipients: 1 })
  })

  it('create_alert surfaces API validation errors', async () => {
    stubRunner([{ success: false, statusCode: 400, error: 'Alert conditions need a grouped, chart or summary report' }])
    await expect(tool('reports.create_alert').handler({ reportId: REPORT_ID, name: 'x', cadence: 'daily@08:00', timezone: 'UTC', condition: { measure: 'm', op: '>', value: 1 } }, ctx)).rejects.toThrow()
  })
})
