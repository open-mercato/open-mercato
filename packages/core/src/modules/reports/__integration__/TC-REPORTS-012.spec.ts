import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

/**
 * TC-REPORTS-012: dashboards v2 API contract (spec `.ai/specs/2026-12-02-reports-dashboards-v2.md`).
 *
 * Data is created with the `qa-dash-` prefix and left in place (shared QA database).
 *
 *  1. Tile kinds: report / metric (target, threshold tone, comparison) / gauge / text / record_list run per tile.
 *  2. Record-list tiles honour dashboard parameters (a `parameter` filter must narrow the list).
 *  3. Run-as: only `reports.dashboard.run_as` sets it; field ACL is the intersection (viewer never sees a field
 *     hidden from them, even when the run-as user can); view-as needs `reports.dashboard.view_as`.
 *  4. View-as a user below the viewer in the organization tree is allowed.
 *  5. Dashboard save validation: refresh interval, filter count, record list limit, hidden fields, foreign reports.
 *  6. Save validation rejects tile configs that can never run (unknown column / measure).
 *  7. A dashboard filter mapped to an encrypted field must not silently return 0 rows.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; permission?: string; parentFolderId?: string | null }
type TileResult = {
  tileId: string
  status: string
  rows?: Array<Record<string, unknown>>
  metric?: { value: number | null; target: number | null; tone: string; comparisonAvailable: boolean; previous: number | null }
  gauge?: { value: number | null; fraction: number; tone: string }
  error?: { code: string; fields?: string[] }
  runAs?: { kind: string; userId: string }
  filters: { applied: string[]; ignored: string[] }
}

const suffix = () => Date.now().toString(36)

async function folders(request: APIRequestContext, token: string) {
  const res = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
  expect(res.ok()).toBe(true)
  const items = ((await res.json()) as { items: FolderItem[] }).items
  return {
    mine: items.find((f) => f.kind === 'private' && f.ownedByViewer)!,
    pub: items.find((f) => f.kind === 'public' && !f.parentFolderId)!,
  }
}

async function userId(token: string): Promise<string> {
  const payload = JSON.parse(Buffer.from(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { sub: string; orgId: string }
  return payload.sub
}

async function orgId(token: string): Promise<string> {
  const payload = JSON.parse(Buffer.from(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { sub: string; orgId: string }
  return payload.orgId
}

async function createReport(request: APIRequestContext, token: string, data: Record<string, unknown>): Promise<string> {
  const res = await apiRequest(request, 'POST', '/api/reports/reports', { token, data })
  expect(res.status(), `report create: ${await res.text()}`).toBe(201)
  return ((await res.json()) as { id: string }).id
}

async function createDashboard(request: APIRequestContext, token: string, data: Record<string, unknown>): Promise<string> {
  const res = await apiRequest(request, 'POST', '/api/reports/dashboards', { token, data })
  expect(res.status(), `dashboard create: ${await res.text()}`).toBe(201)
  return ((await res.json()) as { id: string }).id
}

async function runTile(request: APIRequestContext, token: string, dashboardId: string, tileId: string, body: Record<string, unknown> = {}) {
  const res = await apiRequest(request, 'POST', `/api/reports/dashboards/${dashboardId}/tiles/${tileId}/run`, { token, data: { tier: 'run', ...body } })
  return { status: res.status(), body: (await res.json()) as TileResult & { error?: { code: string } } }
}

test.describe('TC-REPORTS-012: dashboards v2 API', () => {
  test('tile kinds run per tile with per-tile status', async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const { pub } = await folders(request, admin)
    const reportId = await createReport(request, admin, {
      folderId: pub.id,
      name: `qa-dash- 012 kinds ${suffix()}`,
      type: 'grouped',
      datasetId: 'customers.entities',
      parameters: [{ key: 'created', kind: 'date_range' }],
      definition: {
        type: 'grouped',
        fields: ['kind'],
        groupBy: ['kind'],
        measures: [{ field: 'id', aggregation: 'count', alias: 'entities' }],
        filters: [{ kind: 'parameter', field: 'created_at', op: 'between', parameter: 'created' }],
        sort: [],
      },
    })
    const dashboardId = await createDashboard(request, admin, {
      folderId: pub.id,
      name: `qa-dash- 012 kinds ${suffix()}`,
      layout: {
        tiles: [
          { id: 'r', kind: 'report', reportId, x: 0, y: 0, w: 6, h: 4 },
          {
            id: 'm', kind: 'metric', reportId, x: 6, y: 0, w: 3, h: 2,
            paramBindings: { created: { source: 'literal', value: 'last_30_days' } },
            metric: { measure: 'entities', comparison: 'previous_period', target: { source: 'number', value: 1 }, thresholds: [{ upTo: 0, tone: 'error' }, { upTo: null, tone: 'success' }] },
          },
          { id: 'm_nodate', kind: 'metric', reportId, x: 6, y: 2, w: 3, h: 2, metric: { measure: 'entities', comparison: 'previous_period' } },
          { id: 'g', kind: 'gauge', reportId, x: 9, y: 0, w: 3, h: 2, gauge: { measure: 'entities', min: 0, max: 1_000_000 } },
          { id: 't', kind: 'text', x: 0, y: 4, w: 6, h: 2, text: { markdown: '# Notes\n[x](javascript:alert(1))' } },
          { id: 'l', kind: 'record_list', x: 6, y: 4, w: 6, h: 4, recordList: { datasetId: 'customers.deals', columns: ['title', 'status'], limit: 3 } },
        ],
      },
    })

    const report = await runTile(request, admin, dashboardId, 'r')
    expect(report.status).toBe(200)
    expect(report.body.status).toBe('ok')

    const metric = await runTile(request, admin, dashboardId, 'm')
    expect(metric.body.status).toBe('ok')
    expect(metric.body.metric?.target).toBe(1)
    expect(metric.body.metric?.comparisonAvailable).toBe(true)
    expect(typeof metric.body.metric?.previous).toBe('number')
    expect(metric.body.metric?.tone).toBe((metric.body.metric?.value ?? 0) > 0 ? 'success' : 'error')

    // No date range bound: the comparison cannot run and says so.
    const noDate = await runTile(request, admin, dashboardId, 'm_nodate')
    expect(noDate.body.status).toBe('ok')
    expect(noDate.body.metric?.comparisonAvailable).toBe(false)

    const gauge = await runTile(request, admin, dashboardId, 'g')
    expect(gauge.body.status).toBe('ok')
    expect(gauge.body.gauge!.fraction).toBeGreaterThanOrEqual(0)
    expect(gauge.body.gauge!.fraction).toBeLessThanOrEqual(1)

    const text = await runTile(request, admin, dashboardId, 't')
    expect(text.body.status).toBe('ok')

    const list = await runTile(request, admin, dashboardId, 'l')
    expect(list.body.status).toBe('ok')
    expect((list.body.rows ?? []).length).toBeLessThanOrEqual(3)
    for (const row of list.body.rows ?? []) expect(Object.keys(row).sort()).toEqual(['id', 'status', 'title'])

    const missing = await runTile(request, admin, dashboardId, 'nope')
    expect(missing.status).toBe(404)
  })

  test('record list tile honours dashboard parameters', async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const { pub } = await folders(request, admin)
    const dashboardId = await createDashboard(request, admin, {
      folderId: pub.id,
      name: `qa-dash- 012 list params ${suffix()}`,
      parameters: [{ key: 'k', kind: 'string' }],
      layout: {
        tiles: [{
          id: 'l', kind: 'record_list', x: 0, y: 0, w: 6, h: 4,
          recordList: { datasetId: 'customers.entities', columns: ['kind'], filters: [{ kind: 'parameter', field: 'kind', op: 'eq', parameter: 'k' }], limit: 20 },
        }],
      },
    })
    const run = await runTile(request, admin, dashboardId, 'l', { params: { k: 'company' } })
    expect(run.body.status).toBe('ok')
    const kinds = new Set((run.body.rows ?? []).map((row) => row.kind))
    expect([...kinds], 'only companies may be listed when k=company').toEqual(kinds.size ? ['company'] : [])
  })

  test('run-as: setter feature, field ACL intersection, view-as feature', async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const employee = await getAuthToken(request, 'employee')
    const adminId = await userId(admin)
    const employeeId = await userId(employee)
    const { pub } = await folders(request, admin)
    const reportId = await createReport(request, admin, {
      folderId: pub.id,
      name: `qa-dash- 012 runas ${suffix()}`,
      type: 'grouped',
      datasetId: 'customers.entities',
      definition: { type: 'grouped', fields: ['kind'], groupBy: ['kind'], measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [], sort: [] },
    })
    const dashboardId = await createDashboard(request, admin, {
      folderId: pub.id,
      name: `qa-dash- 012 runas ${suffix()}`,
      layout: {
        tiles: [
          { id: 'r', kind: 'report', reportId, x: 0, y: 0, w: 6, h: 4 },
          // primary_email is gated by customers.view_pii: admin holds it, employee does not.
          { id: 'pii', kind: 'record_list', x: 6, y: 0, w: 6, h: 4, recordList: { datasetId: 'customers.entities', columns: ['display_name', 'primary_email'], limit: 5 } },
        ],
      },
    })

    const byEmployee = await apiRequest(request, 'PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { token: employee, data: { mode: 'specified_user', runAsUserId: employeeId } })
    expect(byEmployee.status(), 'run-as needs reports.dashboard.run_as').toBe(403)

    const unknownUser = await apiRequest(request, 'PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { token: admin, data: { mode: 'specified_user', runAsUserId: '00000000-0000-4000-8000-000000000000' } })
    expect(unknownUser.status()).toBe(400)

    const set = await apiRequest(request, 'PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { token: admin, data: { mode: 'specified_user', runAsUserId: adminId, allowViewAs: true } })
    expect(set.ok(), await set.text()).toBe(true)

    const identity = await apiRequest(request, 'GET', `/api/reports/dashboards/${dashboardId}/run-as`, { token: employee })
    expect(((await identity.json()) as { runAsUserName: string | null }).runAsUserName).toBe('admin@acme.com')

    const adminPii = await runTile(request, admin, dashboardId, 'pii')
    expect(adminPii.body.status).toBe('ok')

    const employeeReport = await runTile(request, employee, dashboardId, 'r')
    expect(employeeReport.body.status).toBe('ok')
    expect(employeeReport.body.runAs).toEqual({ kind: 'run_as', userId: adminId })

    const employeePii = await runTile(request, employee, dashboardId, 'pii')
    expect(employeePii.body.status, 'viewer must never see a field hidden from them').toBe('forbidden')
    expect(employeePii.body.error?.fields).toEqual(['primary_email'])
    expect(JSON.stringify(employeePii.body)).not.toContain('@')

    const viewAsWithoutFeature = await runTile(request, employee, dashboardId, 'r', { viewAsUserId: employeeId })
    expect(viewAsWithoutFeature.status).toBe(403)
    expect(viewAsWithoutFeature.body.error?.code).toBe('view_as_forbidden')

    const viewAsPeer = await runTile(request, admin, dashboardId, 'r', { viewAsUserId: employeeId })
    expect(viewAsPeer.status, 'a peer in the same organization is not below the viewer').toBe(403)

    const viewAsSelf = await runTile(request, admin, dashboardId, 'r', { viewAsUserId: adminId })
    expect(viewAsSelf.status).toBe(200)
  })

  test('view-as a user below the viewer in the organization tree', async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const adminId = await userId(admin)
    const parentOrg = await orgId(admin)
    const { pub } = await folders(request, admin)

    const org = await apiRequest(request, 'POST', '/api/directory/organizations', { token: admin, data: { name: `qa-dash- 012 child ${suffix()}`, parentId: parentOrg } })
    expect(org.status(), await org.text()).toBe(201)
    const childOrgId = ((await org.json()) as { id: string }).id
    const email = `qa-dash-012-${suffix()}@acme.test`
    const user = await apiRequest(request, 'POST', '/api/auth/users', { token: admin, data: { email, name: 'qa-dash- 012 sub', password: 'Secret123!qa', organizationId: childOrgId, roles: ['employee'] } })
    expect(user.status(), await user.text()).toBe(201)
    const subId = ((await user.json()) as { id: string }).id

    const reportId = await createReport(request, admin, {
      folderId: pub.id,
      name: `qa-dash- 012 viewas ${suffix()}`,
      type: 'grouped',
      datasetId: 'customers.entities',
      definition: { type: 'grouped', fields: ['kind'], groupBy: ['kind'], measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [], sort: [] },
    })
    const dashboardId = await createDashboard(request, admin, {
      folderId: pub.id,
      name: `qa-dash- 012 viewas ${suffix()}`,
      layout: { tiles: [{ id: 'r', kind: 'report', reportId, x: 0, y: 0, w: 6, h: 4 }] },
    })
    const set = await apiRequest(request, 'PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { token: admin, data: { mode: 'specified_user', runAsUserId: adminId, allowViewAs: true } })
    expect(set.ok()).toBe(true)

    const viewAs = await runTile(request, admin, dashboardId, 'r', { viewAsUserId: subId })
    expect(viewAs.status, `view-as a subordinate answered ${JSON.stringify(viewAs.body)}`).toBe(200)
    expect(viewAs.body.runAs).toEqual({ kind: 'view_as', userId: subId })
  })

  test('dashboard save validation', async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const employee = await getAuthToken(request, 'employee')
    const { mine } = await folders(request, employee)
    const { mine: adminMine } = await folders(request, admin)
    const adminPrivateReport = await createReport(request, admin, {
      folderId: adminMine.id,
      name: `qa-dash- 012 private ${suffix()}`,
      type: 'grouped',
      datasetId: 'customers.entities',
      definition: { type: 'grouped', fields: ['kind'], groupBy: ['kind'], measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [], sort: [] },
    })
    const post = (layout: unknown, extra: Record<string, unknown> = {}) =>
      apiRequest(request, 'POST', '/api/reports/dashboards', { token: employee, data: { folderId: mine.id, name: `qa-dash- 012 v ${suffix()}`, layout, ...extra } })
    const textTile = (id: string) => ({ id, kind: 'text', x: 0, y: 0, w: 1, h: 1, text: { markdown: 'x' } })
    const staticFilter = (id: string) => ({ id, label: id, mode: 'single', source: { type: 'static', options: [{ value: 1 }] } })

    expect((await post({ tiles: [] }, { refreshIntervalMinutes: 1 })).status()).toBe(400)
    expect((await post({ tiles: [] }, { filters: { filters: ['a', 'b', 'c', 'd', 'e', 'f'].map(staticFilter) } })).status()).toBe(400)
    expect((await post({ tiles: [textTile('a'), textTile('a')] })).status()).toBe(400)
    expect((await post({ tiles: [{ id: 'a', kind: 'text', x: 0, y: 0, w: 1, h: 1, text: { markdown: 'a'.repeat(10_001) } }] })).status()).toBe(400)
    expect((await post({ tiles: [{ id: 'l', kind: 'record_list', x: 0, y: 0, w: 1, h: 1, recordList: { datasetId: 'customers.entities', columns: ['kind'], limit: 21 } }] })).status()).toBe(400)
    expect((await post({ tiles: [{ id: 'l', kind: 'record_list', x: 0, y: 0, w: 1, h: 1, recordList: { datasetId: 'customers.entities', columns: ['primary_email'] } }] })).status()).toBe(403)
    expect((await post({ tiles: [{ id: 'l', kind: 'record_list', x: 0, y: 0, w: 1, h: 1, recordList: { datasetId: 'customers.entities', columns: ['kind'], sort: [{ field: 'primary_email', dir: 'asc' }] } }] })).status()).toBe(403)
    expect((await post({ tiles: [{ id: 'r', kind: 'report', reportId: adminPrivateReport, x: 0, y: 0, w: 1, h: 1 }] })).status()).toBe(403)
    expect((await post({ tiles: [] }, { filters: { filters: [], mappings: { t: { zz: 'kind' } } } })).status()).toBe(400)
  })

  test('dashboard save rejects tile configs that cannot run', async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const { mine } = await folders(request, admin)
    const reportId = await createReport(request, admin, {
      folderId: mine.id,
      name: `qa-dash- 012 cfg ${suffix()}`,
      type: 'grouped',
      datasetId: 'customers.entities',
      definition: { type: 'grouped', fields: ['kind'], groupBy: ['kind'], measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [], sort: [] },
    })
    const unknownColumn = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token: admin,
      data: { folderId: mine.id, name: `qa-dash- 012 cfg ${suffix()}`, layout: { tiles: [{ id: 'l', kind: 'record_list', x: 0, y: 0, w: 1, h: 1, recordList: { datasetId: 'customers.entities', columns: ['nope'] } }] } },
    })
    expect(unknownColumn.status()).toBe(400)
    const unknownMeasure = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token: admin,
      data: { folderId: mine.id, name: `qa-dash- 012 cfg ${suffix()}`, layout: { tiles: [{ id: 'm', kind: 'metric', reportId, x: 0, y: 0, w: 1, h: 1, metric: { measure: 'nope' } }] } },
    })
    expect(unknownMeasure.status()).toBe(400)
  })

  test('dashboard filter on an encrypted field never silently returns zero rows', async ({ request }) => {
    const admin = await getAuthToken(request, 'admin')
    const { pub } = await folders(request, admin)
    const name = `qa-dash- 012 enc ${suffix()}`
    const company = await apiRequest(request, 'POST', '/api/customers/companies', { token: admin, data: { displayName: name } })
    expect(company.status()).toBe(201)
    const reportId = await createReport(request, admin, {
      folderId: pub.id,
      name: `qa-dash- 012 enc ${suffix()}`,
      type: 'grouped',
      datasetId: 'customers.entities',
      definition: { type: 'grouped', fields: ['kind'], groupBy: ['kind'], measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [], sort: [] },
    })
    const dashboardId = await createDashboard(request, admin, {
      folderId: pub.id,
      name: `qa-dash- 012 enc ${suffix()}`,
      layout: { tiles: [{ id: 'r', kind: 'report', reportId, x: 0, y: 0, w: 6, h: 4 }] },
      filters: {
        filters: [{ id: 'name', label: 'Name', mode: 'single', source: { type: 'static', options: [{ value: name }] } }],
        mappings: { r: { name: 'display_name' } },
      },
    })
    const run = await runTile(request, admin, dashboardId, 'r', { filters: { name } })
    const matched = (run.body.rows ?? []).reduce((sum, row) => sum + Number(row.n ?? 0), 0)
    // Either the filter matches the company or the server refuses the filter; a silent empty result is wrong.
    expect(run.body.status === 'error' || matched === 1, `got ${JSON.stringify(run.body).slice(0, 300)}`).toBe(true)
  })
})
