import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { createApiKeyFixture } from '@open-mercato/core/modules/core/__integration__/helpers/apiKeysFixtures'

/**
 * TC-REPORTS-033: the `reports.*` AI tools, called live.
 *
 *  1. The tool list follows the caller's ACL (the employee has no `reports.embed.manage`). The
 *     report-builder tools (`.ai/specs/2026-12-11-reports-review-feedback-round-2.md`, P4.1) need
 *     `reports.view` (list_datasets, list_reports) or `reports.view` + `reports.author` (preview_report
 *     and the create / update / dashboard mutations); both roles hold them, so both lists include them.
 *  2. The 8 read tools run through `POST /api/ai_assistant/tools/execute`:
 *     run_report (sync and background), get_execution, export_report, list_dashboards,
 *     run_dashboard_tile, list_record_embeds, describe_dataset, list_snapshots.
 *  3. The 3 mutation tools are refused on that direct route (403): they need the
 *     approval flow of the agent chat or an MCP server.
 *  4. Through an MCP HTTP server (`mercato ai_assistant mcp:serve-http`, mutation mode
 *     `direct`) with a session token: create_record_embed, create_alert and
 *     cancel_execution change data, and the API shows the change.
 *  5. ACL holds for the employee: no access to the admin's private report through any
 *     tool, describe_dataset hides fields the employee may not read, and
 *     create_record_embed is refused on MCP.
 *
 * Part 4 and the MCP half of part 5 need the MCP server at `OM_QA_MCP_URL`
 * (default http://127.0.0.1:39301). They are skipped when it does not answer.
 */

type ToolResponse<T = Record<string, unknown>> = { status: number; body: { success: boolean; result?: T; error?: string; code?: string } }
type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }

const MCP_URL = process.env.OM_QA_MCP_URL || 'http://127.0.0.1:39301'

type Ctx = {
  request: APIRequestContext
  admin: string
  employee: string
  adminId: string
  folderId: string
  source: string
  reportId: string
  dashboardId: string
  snapshotId: string
  mcpAvailable: boolean
  mcpKey: string
}

function tokenSub(token: string): string {
  return (JSON.parse(Buffer.from(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { sub: string }).sub
}

test.describe('TC-REPORTS-033: reports AI tools', () => {
  test.describe.configure({ timeout: 180_000, retries: 0 })
  const ctx = {} as Ctx
  const cleanup: Array<{ path: string; id: string }> = []
  const dealIds: string[] = []

  async function tool<T = Record<string, unknown>>(toolName: string, args: Record<string, unknown>, token = ctx.admin): Promise<ToolResponse<T>> {
    const response = await apiRequest(ctx.request, 'POST', '/api/ai_assistant/tools/execute', { token, data: { toolName, args } })
    return { status: response.status(), body: (await response.json().catch(() => ({ success: false }))) as ToolResponse<T>['body'] }
  }

  async function mcpCall(toolName: string, args: Record<string, unknown>, userToken: string): Promise<{ isError: boolean; data: Record<string, unknown> | null; text: string }> {
    const session = await apiRequest(ctx.request, 'POST', '/api/ai_assistant/session-key', { token: userToken })
    expect(session.ok(), `session key: ${session.status()}`).toBe(true)
    const sessionToken = ((await session.json()) as { sessionToken: string }).sessionToken
    const response = await ctx.request.post(`${MCP_URL}/mcp`, {
      headers: { 'x-api-key': ctx.mcpKey, 'x-om-session-token': sessionToken, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: { ...args, _sessionToken: sessionToken } } },
    })
    expect(response.status(), `MCP ${toolName}`).toBe(200)
    const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ type: string; text: string }> }; error?: { message: string } }
    const text = body.result?.content?.map((part) => part.text).join('\n') ?? body.error?.message ?? ''
    let data: Record<string, unknown> | null = null
    try {
      data = JSON.parse(text) as Record<string, unknown>
    } catch {
      data = null
    }
    return { isError: body.result?.isError === true || Boolean(body.error), data, text }
  }

  test.beforeAll(async () => {
    const request = await playwrightRequest.newContext({ baseURL: process.env.BASE_URL || 'http://localhost:3000' })
    ctx.request = request
    ctx.admin = await getAuthToken(request, 'admin')
    ctx.employee = await getAuthToken(request, 'employee')
    ctx.adminId = tokenSub(ctx.admin)
    ctx.source = `qa-ai-033-${Date.now().toString(36)}`
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token: ctx.admin })
    ctx.folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id

    for (const [status, valueAmount] of [['won', 120], ['won', 80], ['open', 50]] as const) {
      const deal = await apiRequest(request, 'POST', '/api/customers/deals', {
        token: ctx.admin,
        data: { title: `TC033 ${status} ${valueAmount}`, source: ctx.source, status, valueAmount, valueCurrency: 'USD' },
      })
      expect(deal.ok(), await deal.text()).toBe(true)
      dealIds.push(((await deal.json()) as { id: string }).id)
    }

    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token: ctx.admin,
      data: {
        folderId: ctx.folderId,
        name: `TC033 deals ${ctx.source}`,
        type: 'grouped',
        datasetId: 'customers.deals',
        definition: {
          type: 'grouped',
          fields: ['status'],
          groupBy: ['status'],
          measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'total' }, { field: 'id', aggregation: 'count', alias: 'n' }],
          filters: [{ kind: 'literal', field: 'source', op: 'eq', value: ctx.source }],
          sort: [{ field: 'status', dir: 'asc' }],
        },
      },
    })
    expect(report.status(), await report.text()).toBe(201)
    ctx.reportId = ((await report.json()) as { id: string }).id
    cleanup.push({ path: '/api/reports/reports', id: ctx.reportId })

    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token: ctx.admin,
      data: { folderId: ctx.folderId, name: `TC033 dash ${ctx.source}`, layout: { tiles: [{ id: 'r', kind: 'report', reportId: ctx.reportId, x: 0, y: 0, w: 6, h: 4 }] } },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    ctx.dashboardId = ((await dashboard.json()) as { id: string }).id
    cleanup.push({ path: '/api/reports/dashboards', id: ctx.dashboardId })

    const snapshot = await apiRequest(request, 'POST', '/api/reports/snapshots', {
      token: ctx.admin,
      data: { reportId: ctx.reportId, name: `TC033 snap ${ctx.source}`, cadence: 'daily@03:00', timezone: 'UTC', enabled: false },
    })
    expect(snapshot.status(), await snapshot.text()).toBe(201)
    ctx.snapshotId = ((await snapshot.json()) as { id: string }).id
    cleanup.push({ path: '/api/reports/snapshots', id: ctx.snapshotId })

    ctx.mcpAvailable = await request.get(`${MCP_URL}/health`, { timeout: 3_000 }).then((r) => r.ok()).catch(() => false)
    if (ctx.mcpAvailable) {
      const key = await createApiKeyFixture(request, ctx.admin, `TC033 mcp ${ctx.source}`)
      ctx.mcpKey = key.secret
      cleanup.push({ path: '/api/api_keys/keys', id: key.id })
    }
  })

  test.afterAll(async () => {
    for (const entry of cleanup.reverse()) {
      if (entry.path === '/api/api_keys/keys') {
        await apiRequest(ctx.request, 'DELETE', `/api/api_keys/keys?id=${entry.id}`, { token: ctx.admin }).catch(() => undefined)
      } else {
        await deleteEntityByBody(ctx.request, ctx.admin, entry.path, entry.id)
      }
    }
    for (const id of dealIds) await deleteEntityByBody(ctx.request, ctx.admin, '/api/customers/deals', id)
    await ctx.request.dispose()
  })

  test('the tool list follows the caller ACL', async () => {
    const list = async (token: string) => {
      const response = await apiRequest(ctx.request, 'GET', '/api/ai_assistant/tools', { token })
      expect(response.ok()).toBe(true)
      return ((await response.json()) as { tools: Array<{ name: string }> }).tools.map((entry) => entry.name).filter((name) => name.startsWith('reports.')).sort()
    }
    const all = [
      'reports.add_dashboard_tile', 'reports.cancel_execution', 'reports.create_alert', 'reports.create_dashboard',
      'reports.create_record_embed', 'reports.create_report', 'reports.describe_dataset', 'reports.export_dashboard',
      'reports.export_report', 'reports.get_execution', 'reports.list_dashboards', 'reports.list_datasets',
      'reports.list_record_embeds', 'reports.list_reports', 'reports.list_snapshots', 'reports.preview_report',
      'reports.run_dashboard_tile', 'reports.run_report', 'reports.update_report',
    ]
    expect(await list(ctx.admin)).toEqual(all)
    expect(await list(ctx.employee)).toEqual(all.filter((name) => name !== 'reports.create_record_embed'))
  })

  test('run_report runs sync and in the background; get_execution returns the rows', async () => {
    const sync = await tool<{ status: string; rows: Array<Record<string, unknown>>; total: number }>('reports.run_report', { reportId: ctx.reportId })
    expect(sync.status, JSON.stringify(sync.body)).toBe(200)
    expect(sync.body.result?.status).toBe('completed')
    const byStatus = Object.fromEntries(sync.body.result!.rows.map((row) => [row.status, Number(row.total)]))
    expect(byStatus).toEqual({ open: 50, won: 200 })

    const background = await tool<{ status: string; executionId: string }>('reports.run_report', { reportId: ctx.reportId, background: true })
    expect(background.body.result?.status).toBe('running')
    const executionId = background.body.result!.executionId
    await expect.poll(async () => (await tool<{ status: string }>('reports.get_execution', { executionId })).body.result?.status, { timeout: 60_000 }).toBe('completed')
    const done = await tool<{ status: string; rows: Array<Record<string, unknown>>; total: number }>('reports.get_execution', { executionId })
    expect(done.body.result?.total).toBe(2)
    expect(done.body.result?.rows.map((row) => row.status).sort()).toEqual(['open', 'won'])
  })

  test('export_report produces a file that get_execution links to', async () => {
    const started = await tool<{ status: string; executionId: string; format: string }>('reports.export_report', { reportId: ctx.reportId, format: 'csv' })
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    expect(started.body.result?.format).toBe('csv')
    const executionId = started.body.result!.executionId
    await expect.poll(async () => (await tool<{ downloadUrl: string | null }>('reports.get_execution', { executionId })).body.result?.downloadUrl ?? null, { timeout: 60_000 }).not.toBeNull()
    const status = await tool<{ downloadUrl: string }>('reports.get_execution', { executionId })
    const file = await apiRequest(ctx.request, 'GET', status.body.result!.downloadUrl, { token: ctx.admin })
    expect(file.status()).toBe(200)
    expect(await file.text()).toContain('won')
  })

  test('list_dashboards and run_dashboard_tile', async () => {
    const listed = await tool<{ dashboards: Array<{ id: string; tiles: Array<{ id: string; reportId: string | null }> }> }>('reports.list_dashboards', { q: ctx.source })
    expect(listed.status).toBe(200)
    const dashboard = listed.body.result!.dashboards.find((entry) => entry.id === ctx.dashboardId)
    expect(dashboard?.tiles).toEqual([{ id: 'r', kind: 'report', title: null, reportId: ctx.reportId }])
    const tile = await tool<{ status: string; rows: Array<Record<string, unknown>> }>('reports.run_dashboard_tile', { dashboardId: ctx.dashboardId, tileId: 'r' })
    expect(tile.body.result?.status).toBe('ok')
    expect(tile.body.result?.rows.length).toBe(2)
  })

  test('list_record_embeds, describe_dataset and list_snapshots', async () => {
    const embeds = await tool<{ hosts: Array<{ spotId: string; fields: Array<{ path: string }> }> }>('reports.list_record_embeds', {})
    expect(embeds.status).toBe(200)
    expect(embeds.body.result!.hosts.some((host) => host.spotId.startsWith('detail:customers.company'))).toBe(true)

    const described = await tool<{ fields: Array<{ key: string }>; formulaFunctions: string[] }>('reports.describe_dataset', { datasetId: 'customers.deals' })
    expect(described.status).toBe(200)
    expect(described.body.result!.fields.map((field) => field.key)).toEqual(expect.arrayContaining(['status', 'value_amount']))
    expect(described.body.result!.formulaFunctions.length).toBeGreaterThan(0)

    const snapshots = await tool<{ snapshots: Array<{ id: string; datasetId: string; enabled: boolean }> }>('reports.list_snapshots', { reportId: ctx.reportId })
    expect(snapshots.status).toBe(200)
    expect(snapshots.body.result!.snapshots).toEqual([expect.objectContaining({ id: ctx.snapshotId, enabled: false })])
    expect(snapshots.body.result!.snapshots[0].datasetId).toMatch(/^reports\.snapshot_/)
  })

  test('mutation tools are refused on the direct tools route', async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ['reports.cancel_execution', { executionId: ctx.snapshotId }],
      ['reports.create_record_embed', { hostSpotId: 'detail:customers.company:after-header', artifactType: 'report', artifactId: ctx.reportId }],
      ['reports.create_alert', { reportId: ctx.reportId, name: 'x', cadence: 'daily@08:00', timezone: 'UTC', condition: { measure: 'total', op: '>', value: 1 } }],
    ]
    for (const [name, args] of calls) {
      const out = await tool(name, args)
      expect(out.status, name).toBe(403)
      expect(out.body.success).toBe(false)
    }
  })

  test('employee: no access to the admin private report, field ACL in describe_dataset', async () => {
    const run = await tool('reports.run_report', { reportId: ctx.reportId }, ctx.employee)
    expect(run.body.success).toBe(false)
    expect([400, 403]).toContain(run.status)
    const exported = await tool('reports.export_report', { reportId: ctx.reportId, format: 'csv' }, ctx.employee)
    expect(exported.body.success).toBe(false)
    const tile = await tool('reports.run_dashboard_tile', { dashboardId: ctx.dashboardId, tileId: 'r' }, ctx.employee)
    expect(tile.body.success).toBe(false)
    const listed = await tool<{ dashboards: Array<{ id: string }> }>('reports.list_dashboards', { q: ctx.source }, ctx.employee)
    expect(listed.body.result?.dashboards.some((entry) => entry.id === ctx.dashboardId)).toBe(false)

    const adminFields = (await tool<{ fields: Array<{ key: string }> }>('reports.describe_dataset', { datasetId: 'customers.entities' })).body.result!.fields.map((field) => field.key)
    const employeeFields = (await tool<{ fields: Array<{ key: string }> }>('reports.describe_dataset', { datasetId: 'customers.entities' }, ctx.employee)).body.result!.fields.map((field) => field.key)
    expect(adminFields).toContain('primary_email')
    expect(employeeFields).not.toContain('primary_email')
  })

  test('MCP: create_record_embed, create_alert and cancel_execution change data', async () => {
    test.skip(!ctx.mcpAvailable, `no MCP server at ${MCP_URL}`)
    const hosts = (await tool<{ hosts: Array<{ spotId: string }> }>('reports.list_record_embeds', {})).body.result!.hosts
    const spot = hosts.find((host) => host.spotId.startsWith('detail:customers.company'))!.spotId
    const title = `TC033 embed ${ctx.source}`
    const embed = await mcpCall('reports.create_record_embed', { hostSpotId: spot, artifactType: 'report', artifactId: ctx.reportId, title, placement: 'bottom', size: 'compact' }, ctx.admin)
    expect(embed.isError, embed.text).toBe(false)
    const embedId = embed.data!.embedId as string
    cleanup.push({ path: '/api/reports/embeds', id: embedId })
    const embeds = await apiRequest(ctx.request, 'GET', `/api/reports/embeds?spot=${encodeURIComponent(spot)}&pageSize=100`, { token: ctx.admin })
    const stored = ((await embeds.json()) as { items: Array<{ id: string; displayTitle: string | null; placement: string; size: string }> }).items.find((item) => item.id === embedId)
    expect(stored).toEqual(expect.objectContaining({ displayTitle: title, placement: 'bottom', size: 'compact' }))

    const alertName = `TC033 alert ${ctx.source}`
    const alert = await mcpCall('reports.create_alert', {
      reportId: ctx.reportId,
      name: alertName,
      cadence: 'daily@07:30',
      timezone: 'Europe/Warsaw',
      condition: { measure: 'total', op: '>', value: 100, scope: 'any_group', channels: ['in_app'] },
    }, ctx.admin)
    expect(alert.isError, alert.text).toBe(false)
    expect(alert.data!.recipients).toBe(1)
    const scheduleId = alert.data!.scheduleId as string
    cleanup.push({ path: '/api/reports/schedules', id: scheduleId })
    const schedules = await apiRequest(ctx.request, 'GET', '/api/reports/schedules?pageSize=100', { token: ctx.admin })
    const schedule = ((await schedules.json()) as { items: Array<{ id: string; name: string; cadence: string; condition: Record<string, unknown> | null; recipients: Array<{ type: string; userId?: string }> }> }).items.find((item) => item.id === scheduleId)
    expect(schedule?.name).toBe(alertName)
    expect(schedule?.cadence).toBe('daily@07:30')
    expect(schedule?.condition).toEqual(expect.objectContaining({ measure: 'total', op: '>', value: 100, scope: 'any_group' }))
    expect(schedule?.recipients).toEqual([expect.objectContaining({ type: 'user', userId: ctx.adminId })])

    const background = await tool<{ executionId: string }>('reports.run_report', { reportId: ctx.reportId, background: true })
    const executionId = background.body.result!.executionId
    const cancelled = await mcpCall('reports.cancel_execution', { executionId }, ctx.admin)
    expect(cancelled.isError, cancelled.text).toBe(false)
    // The run is small: it may finish before the cancel lands (cancelling a finished run is a no-op).
    await expect.poll(async () => (await tool<{ status: string }>('reports.get_execution', { executionId })).body.result?.status, { timeout: 30_000 }).toMatch(/^(cancelled|completed)$/)
  })

  test('MCP: ACL holds for the employee', async () => {
    test.skip(!ctx.mcpAvailable, `no MCP server at ${MCP_URL}`)
    const embed = await mcpCall('reports.create_record_embed', { hostSpotId: 'detail:customers.company:after-header', artifactType: 'report', artifactId: ctx.reportId }, ctx.employee)
    expect(embed.isError, embed.text).toBe(true)
    const alert = await mcpCall('reports.create_alert', {
      reportId: ctx.reportId, name: `TC033 employee alert ${ctx.source}`, cadence: 'daily@07:30', timezone: 'UTC', condition: { measure: 'total', op: '>', value: 1 },
    }, ctx.employee)
    expect(alert.isError, alert.text).toBe(true)
    const run = await mcpCall('reports.run_report', { reportId: ctx.reportId }, ctx.employee)
    expect(run.isError, run.text).toBe(true)
  })
})
