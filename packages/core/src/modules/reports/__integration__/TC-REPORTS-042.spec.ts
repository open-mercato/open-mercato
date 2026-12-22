import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-042: duplicate reports and dashboards (API, spec `2026-12-11-reports-review-feedback-round-2.md` #5).
 *
 *  1. POST /api/reports/reports/{id}/duplicate copies description, dataset, definition (column formats
 *     included) and parameters into the chosen folder; the copy is owned by the caller and has no schedule.
 *  2. A `definition` in the body ("Save as…" with unsaved changes) replaces the source's and is validated.
 *  3. Unknown ids answer 404; a source the caller cannot view (another user's private report) answers 403.
 *  4. POST /api/reports/dashboards/{id}/duplicate copies layout, parameters, filters and auto-refresh;
 *     the copy runs as the viewer.
 */

type FolderItem = { id: string; name: string; kind: string; ownedByViewer?: boolean; parentFolderId: string | null }
type SavedReport = { id: string; name: string; description: string | null; folderId: string; type: string; datasetId: string; definition: Record<string, unknown>; parameters?: unknown[]; ownedByViewer?: boolean }
type SavedDashboard = { id: string; name: string; folderId: string; layout: { tiles: Array<{ id: string; reportId?: string }> }; parameters?: unknown[]; filters?: unknown; refreshIntervalMinutes?: number | null; runAsMode?: string }

const stamp = Date.now().toString(36)
const MISSING = '00000000-0000-4000-8000-00000000ffff'

test.describe('TC-REPORTS-042: duplicate API', () => {
  test.describe.configure({ timeout: 120_000, retries: 0 })
  let token = ''
  let privateFolderId = ''
  let targetFolderId = ''
  let sourceReportId = ''
  let sourceDashboardId = ''
  let scheduleId = ''
  const reportIds: string[] = []
  const dashboardIds: string[] = []

  const readReport = async (request: APIRequestContext, id: string): Promise<SavedReport> => {
    const response = await apiRequest(request, 'GET', `/api/reports/reports?id=${id}&pageSize=1`, { token })
    return ((await response.json()) as { items: SavedReport[] }).items[0]
  }
  const readDashboard = async (request: APIRequestContext, id: string): Promise<SavedDashboard> => {
    const response = await apiRequest(request, 'GET', `/api/reports/dashboards?id=${id}&pageSize=1`, { token })
    return ((await response.json()) as { items: SavedDashboard[] }).items[0]
  }

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    privateFolderId = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer && !folder.parentFolderId)!.id
    const target = await apiRequest(request, 'POST', '/api/reports/folders', { token, data: { kind: 'private', name: `TC042 target ${stamp}` } })
    expect(target.status(), await target.text()).toBe(201)
    targetFolderId = ((await target.json()) as { id: string }).id

    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId: privateFolderId,
        name: `TC042 source ${stamp}`,
        description: 'Deals by status',
        type: 'grouped',
        datasetId: 'customers.deals',
        parameters: [{ key: 'status_param', kind: 'string' }],
        definition: {
          type: 'grouped',
          fields: [],
          groupBy: ['status'],
          measures: [{ field: 'value_amount', aggregation: 'sum' }],
          filters: [{ kind: 'parameter', field: 'status', op: 'eq', parameter: 'status_param' }],
          sort: [],
          columnFormats: { sum_value_amount: { compact: true } },
        },
      },
    })
    expect(report.status(), await report.text()).toBe(201)
    sourceReportId = ((await report.json()) as { id: string }).id
    reportIds.push(sourceReportId)

    const schedule = await apiRequest(request, 'POST', '/api/reports/schedules', {
      token,
      data: {
        reportId: sourceReportId,
        name: `TC042 schedule ${stamp}`,
        cadence: 'daily@07:00',
        timezone: 'UTC',
        recipients: [{ type: 'email', email: `tc042-${stamp}@example.com` }],
        runAs: 'owner',
        enabled: false,
      },
    })
    expect(schedule.status(), await schedule.text()).toBe(201)
    scheduleId = ((await schedule.json()) as { id: string }).id

    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: {
        folderId: privateFolderId,
        name: `TC042 board ${stamp}`,
        layout: { tiles: [{ id: 'tile_status', kind: 'report', reportId: sourceReportId, x: 0, y: 0, w: 12, h: 4 }] },
        parameters: [{ key: 'status_param', kind: 'string' }],
        refreshIntervalMinutes: 15,
      },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    sourceDashboardId = ((await dashboard.json()) as { id: string }).id
    dashboardIds.push(sourceDashboardId)
  })

  test.afterAll(async ({ request }) => {
    try {
      for (const id of dashboardIds) await apiRequest(request, 'DELETE', `/api/reports/dashboards?id=${id}`, { token }).catch(() => undefined)
      if (scheduleId) await apiRequest(request, 'DELETE', `/api/reports/schedules?id=${scheduleId}`, { token }).catch(() => undefined)
      for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    } finally {
      if (targetFolderId) await apiRequest(request, 'DELETE', `/api/reports/folders?id=${targetFolderId}&withSchedules=true`, { token }).catch(() => undefined)
    }
  })

  test('report copy keeps the definition, formats and parameters, but no schedule', async ({ request }) => {
    const response = await apiRequest(request, 'POST', `/api/reports/reports/${sourceReportId}/duplicate`, {
      token,
      data: { name: `TC042 copy ${stamp}`, folderId: targetFolderId },
    })
    expect(response.status(), await response.text()).toBe(201)
    const copyId = ((await response.json()) as { id: string }).id
    reportIds.push(copyId)
    const [source, copy] = [await readReport(request, sourceReportId), await readReport(request, copyId)]
    expect(copy).toMatchObject({ name: `TC042 copy ${stamp}`, description: 'Deals by status', folderId: targetFolderId, type: 'grouped', datasetId: 'customers.deals' })
    expect(copy.definition).toEqual(source.definition)
    expect(copy.parameters).toEqual(source.parameters)
    const schedules = await apiRequest(request, 'GET', `/api/reports/schedules?reportId=${copyId}&pageSize=10`, { token })
    expect(((await schedules.json()) as { items?: unknown[] }).items ?? []).toHaveLength(0)
  })

  test('"Save as…" stores the draft definition and validates it', async ({ request }) => {
    const draft = { type: 'flat_list', fields: ['title', 'status'], filters: [], sort: [{ field: 'title', dir: 'asc' }] }
    const response = await apiRequest(request, 'POST', `/api/reports/reports/${sourceReportId}/duplicate`, {
      token,
      data: { name: `TC042 draft ${stamp}`, folderId: privateFolderId, definition: draft, parameters: [] },
    })
    expect(response.status(), await response.text()).toBe(201)
    const copyId = ((await response.json()) as { id: string }).id
    reportIds.push(copyId)
    const copy = await readReport(request, copyId)
    expect(copy.type).toBe('flat_list')
    expect(copy.definition).toMatchObject({ fields: ['title', 'status'] })
    expect((await readReport(request, sourceReportId)).type).toBe('grouped')

    const invalid = await apiRequest(request, 'POST', `/api/reports/reports/${sourceReportId}/duplicate`, {
      token,
      data: { name: `TC042 invalid ${stamp}`, folderId: privateFolderId, definition: { type: 'grouped', groupBy: [] } },
    })
    expect(invalid.status()).toBe(400)
  })

  test('unknown ids answer 404, a source the caller cannot view answers 403', async ({ request }) => {
    const missing = await apiRequest(request, 'POST', `/api/reports/reports/${MISSING}/duplicate`, { token, data: { name: 'x', folderId: privateFolderId } })
    expect(missing.status()).toBe(404)
    const missingBoard = await apiRequest(request, 'POST', `/api/reports/dashboards/${MISSING}/duplicate`, { token, data: { name: 'x', folderId: privateFolderId } })
    expect(missingBoard.status()).toBe(404)
    const employee = await getAuthToken(request, 'employee')
    const forbidden = await apiRequest(request, 'POST', `/api/reports/reports/${sourceReportId}/duplicate`, { token: employee, data: { name: 'x', folderId: privateFolderId } })
    expect(forbidden.status()).toBe(403)
  })

  test('dashboard copy keeps tiles, parameters and auto-refresh and runs as the viewer', async ({ request }) => {
    const runAs = await apiRequest(request, 'GET', `/api/reports/dashboards/${sourceDashboardId}/run-as`, { token })
    expect(runAs.status()).toBe(200)
    const response = await apiRequest(request, 'POST', `/api/reports/dashboards/${sourceDashboardId}/duplicate`, {
      token,
      data: { name: `TC042 board copy ${stamp}`, folderId: targetFolderId },
    })
    expect(response.status(), await response.text()).toBe(201)
    const copyId = ((await response.json()) as { id: string }).id
    dashboardIds.push(copyId)
    const copy = await readDashboard(request, copyId)
    expect(copy).toMatchObject({ name: `TC042 board copy ${stamp}`, folderId: targetFolderId, refreshIntervalMinutes: 15 })
    expect(copy.layout.tiles.map((tile) => tile.reportId)).toEqual([sourceReportId])
    expect(copy.parameters).toEqual([{ key: 'status_param', kind: 'string' }])
    const copyRunAs = (await (await apiRequest(request, 'GET', `/api/reports/dashboards/${copyId}/run-as`, { token })).json()) as { mode: string; allowViewAs: boolean }
    expect(copyRunAs).toMatchObject({ mode: 'viewer', allowViewAs: false })
  })
})
