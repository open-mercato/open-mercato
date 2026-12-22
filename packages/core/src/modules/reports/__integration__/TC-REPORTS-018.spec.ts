import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  setRoleAclFeatures,
  setUserAclVisibility,
} from '@open-mercato/core/modules/core/__integration__/helpers/authFixtures'
import { getTokenContext } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'

/**
 * TC-REPORTS-018: reports security (QA area "security-scale").
 *
 * Encodes the access rules of spec 2026-05-15 (RBAC model, folder ACL, field ACL)
 * and the roadmap's tenant/org isolation requirement against the live app:
 *
 *  1. Every reports route answers 401 without a token and 403 without `reports.*` features.
 *  2. A user from another organization cannot list, run, count or export a report (404).
 *  3. A user whose ACL restricts organization visibility must not read the home org through
 *     reports (SEC-01, fixed).
 *  4. Reports must not return more staff time entries than the staff API grants (row-level
 *     RBAC, SEC-02, fixed).
 *  5. Filters and sorts must be limited to declared dataset fields (SEC-03, fixed).
 *  6. Folder create/move must check the parent folder (SEC-04, fixed).
 *  7. A forbidden dashboard tile must not reveal the private report's name in the PDF
 *     export (SEC-07, fixed; unit test pdf-tile-title.test.ts): covered by the tile run API here.
 *
 * Test data is prefixed `qa-sec-` and left in place (the shared run keeps it).
 */

const PASSWORD = 'QaSec!Passw0rd1'
const suffix = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId: string | null }

async function json<T>(res: { json: () => Promise<unknown> }): Promise<T> {
  return (await res.json()) as T
}

async function folders(request: APIRequestContext, token: string): Promise<FolderItem[]> {
  const res = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
  expect(res.status()).toBe(200)
  return (await json<{ items: FolderItem[] }>(res)).items
}

async function createUserWithFeatures(
  request: APIRequestContext,
  adminToken: string,
  input: { tag: string; organizationId: string; features: string[] },
): Promise<{ email: string; userId: string; roleId: string }> {
  const name = `qa-sec-${input.tag}-${suffix()}`
  const roleId = await createRoleFixture(request, adminToken, { name })
  await setRoleAclFeatures(request, adminToken, { roleId, features: input.features })
  const email = `${name}@acme.test`
  const userId = await createUserFixture(request, adminToken, {
    email,
    password: PASSWORD,
    organizationId: input.organizationId,
    roles: [name],
  })
  return { email, userId, roleId }
}

async function createPublicReport(request: APIRequestContext, adminToken: string): Promise<string> {
  const root = (await folders(request, adminToken)).find((f) => f.kind === 'public' && !f.parentFolderId)
  expect(root, 'Public root folder').toBeTruthy()
  const res = await apiRequest(request, 'POST', '/api/reports/reports', {
    token: adminToken,
    data: {
      folderId: root!.id,
      name: `qa-sec-018-public ${suffix()}`,
      type: 'grouped',
      datasetId: 'customers.entities',
      definition: { type: 'grouped', fields: ['kind'], groupBy: ['kind'], measures: [{ field: 'id', aggregation: 'count' }], filters: [], sort: [] },
    },
  })
  expect(res.status(), await res.text()).toBe(201)
  return (await json<{ id: string }>(res)).id
}

test.describe('TC-REPORTS-018: reports security', () => {
  test('every reports route requires auth and a reports feature', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId } = getTokenContext(adminToken)
    const noReports = await createUserWithFeatures(request, adminToken, {
      tag: 'noreports',
      organizationId,
      features: ['customers.people.view', 'customers.companies.view'],
    })
    const noReportsToken = await getAuthToken(request, noReports.email, PASSWORD)
    const id = '00000000-0000-4000-8000-000000000000'
    const routes: Array<[string, string, unknown?]> = [
      ['GET', '/api/reports/reports'],
      ['POST', `/api/reports/reports/${id}/run`, {}],
      ['POST', `/api/reports/reports/${id}/count`, {}],
      ['GET', `/api/reports/reports/${id}/export?format=csv`],
      ['GET', `/api/reports/reports/${id}/materialization`],
      ['POST', `/api/reports/reports/${id}/materialization/refresh`, {}],
      ['GET', '/api/reports/dashboards'],
      ['POST', `/api/reports/dashboards/${id}/run`, {}],
      ['POST', `/api/reports/dashboards/${id}/tiles/t1/run`, {}],
      ['POST', `/api/reports/dashboards/${id}/export`, { format: 'pdf' }],
      ['GET', `/api/reports/dashboards/${id}/run-as`],
      ['GET', '/api/reports/datasets'],
      ['GET', '/api/reports/datasets/customers.entities'],
      ['GET', '/api/reports/datasets/customers.entities/values?field=kind'],
      ['GET', '/api/reports/embeds'],
      ['GET', '/api/reports/embeds/hosts'],
      ['GET', '/api/reports/embeds/render?spot=detail:customers.company:after-header'],
      ['GET', `/api/reports/executions/${id}`],
      ['GET', `/api/reports/executions/${id}/result`],
      ['GET', `/api/reports/executions/${id}/download`],
      ['POST', `/api/reports/executions/${id}/cancel`, {}],
      ['GET', '/api/reports/folders'],
      ['GET', `/api/reports/folder-shares?folderId=${id}`],
      ['GET', '/api/reports/share-principals'],
      ['POST', '/api/reports/preview', {}],
      ['POST', '/api/reports/formulas/validate', {}],
      ['GET', '/api/reports/schedules'],
      ['GET', '/api/reports/snapshots'],
    ]
    for (const [method, path, data] of routes) {
      const anon = await request.fetch(path, { method, data, headers: { 'content-type': 'application/json' } })
      expect(anon.status(), `${method} ${path} without a token`).toBe(401)
      const forbidden = await apiRequest(request, method, path, { token: noReportsToken, data })
      expect(forbidden.status(), `${method} ${path} without reports features`).toBe(403)
    }
  })

  test('a user of another organization cannot reach a report (404)', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const reportId = await createPublicReport(request, adminToken)
    const orgId = await createOrganizationFixture(request, adminToken, { name: `qa-sec-018-org ${suffix()}` })
    const other = await createUserWithFeatures(request, adminToken, {
      tag: 'otherorg',
      organizationId: orgId,
      features: ['reports.view', 'reports.author', 'reports.export', 'customers.people.view', 'customers.companies.view'],
    })
    const token = await getAuthToken(request, other.email, PASSWORD)
    const list = await apiRequest(request, 'GET', `/api/reports/reports?id=${reportId}`, { token })
    expect(list.status()).toBe(200)
    expect((await json<{ items: unknown[] }>(list)).items).toHaveLength(0)
    for (const [method, path] of [
      ['POST', `/api/reports/reports/${reportId}/run`],
      ['POST', `/api/reports/reports/${reportId}/count`],
      ['GET', `/api/reports/reports/${reportId}/export?format=csv`],
    ] as const) {
      const res = await apiRequest(request, method, path, { token, data: method === 'POST' ? {} : undefined })
      expect(res.status(), `${method} ${path}`).toBe(404)
    }
  })

  // SEC-01: reports read the caller's organization scope (ACL `organizations`, switcher),
  // not the JWT home organization.
  test('organization visibility restriction applies to reports like to other modules', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId: homeOrg } = getTokenContext(adminToken)
    const reportId = await createPublicReport(request, adminToken)
    const otherOrg = await createOrganizationFixture(request, adminToken, { name: `qa-sec-018-visible ${suffix()}` })
    const features = ['reports.view', 'reports.author', 'customers.people.view', 'customers.companies.view']
    const user = await createUserWithFeatures(request, adminToken, { tag: 'orgrestricted', organizationId: homeOrg, features })
    await setUserAclVisibility(request, adminToken, { userId: user.userId, organizations: [otherOrg], features })
    const token = await getAuthToken(request, user.email, PASSWORD)

    const companies = await apiRequest(request, 'GET', '/api/customers/companies?pageSize=100', { token })
    expect(companies.status()).toBe(200)
    const companiesTotal = (await json<{ total: number }>(companies)).total
    expect(companiesTotal, 'the customers API honours the org restriction').toBe(0)

    const preview = await apiRequest(request, 'POST', '/api/reports/preview', {
      token,
      data: {
        datasetId: 'customers.entities',
        definition: { type: 'flat_list', fields: ['id', 'display_name'], filters: [{ kind: 'literal', field: 'kind', op: 'eq', value: 'company' }], sort: [] },
      },
    })
    const previewTotal = preview.status() === 200 ? (await json<{ total: number }>(preview)).total : 0
    expect(previewTotal, 'reports preview must not return companies of an organization the user cannot see').toBe(companiesTotal)

    const run = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, { token, data: {} })
    expect([403, 404], 'a report of a hidden organization must not run').toContain(run.status())
  })

  // SEC-02: `staff.time_entries` follows the staff row scope (non-managers see their projects /
  // own entries), like the staff API.
  test('staff time entries in reports respect the staff API row scope', async ({ request }) => {
    const token = await getAuthToken(request, 'employee')
    const api = await apiRequest(request, 'GET', '/api/staff/timesheets/time-entries?pageSize=1', { token })
    test.skip(api.status() !== 200, 'employee cannot list time entries in this dataset')
    const apiTotal = (await json<{ total: number }>(api)).total
    const preview = await apiRequest(request, 'POST', '/api/reports/preview', {
      token,
      data: { datasetId: 'staff.time_entries', definition: { type: 'summary', measures: [{ field: 'id', aggregation: 'count' }], filters: [] } },
    })
    expect(preview.status()).toBe(200)
    const rows = (await json<{ rows: Array<Record<string, unknown>> }>(preview)).rows
    const reportsCount = Number(rows[0]?.count_id ?? rows[0]?.count ?? 0)
    expect(reportsCount, 'reports must not count time entries the staff API hides').toBeLessThanOrEqual(apiTotal)
  })

  // SEC-03: undeclared columns (here `description`, `organization_id`) are refused as filter /
  // sort fields, so table columns past the dataset facade are no filter oracle.
  test('filters and sorts only accept declared dataset fields', async ({ request }) => {
    const token = await getAuthToken(request, 'employee')
    const preview = (definition: unknown) =>
      apiRequest(request, 'POST', '/api/reports/preview', { token, data: { datasetId: 'customers.entities', definition } })
    const undeclaredFilter = await preview({
      type: 'flat_list',
      fields: ['id'],
      filters: [{ kind: 'literal', field: 'description', op: 'is_not_null' }],
      sort: [],
    })
    expect(undeclaredFilter.status(), 'filter on an undeclared column').toBe(400)
    const undeclaredGrouped = await preview({
      type: 'grouped',
      fields: ['kind'],
      groupBy: ['kind'],
      measures: [{ field: 'id', aggregation: 'count' }],
      filters: [{ kind: 'literal', field: 'organization_id', op: 'is_not_null' }],
      sort: [],
    })
    expect(undeclaredGrouped.status(), 'aggregate filter on an undeclared column').toBe(400)
    const undeclaredSort = await preview({ type: 'flat_list', fields: ['id'], filters: [], sort: [{ field: 'temperature', dir: 'asc' }] })
    expect(undeclaredSort.status(), 'sort on an undeclared column').toBe(400)
    const redacted = await preview({ type: 'flat_list', fields: ['id'], filters: [{ kind: 'literal', field: 'primary_phone', op: 'is_not_null' }], sort: [] })
    expect(redacted.status(), 'filter on a field-ACL protected field').toBe(403)
  })

  // SEC-04: folder create / update check `parentFolderId` (another user's private folder, the
  // system Public root, a missing id, another tenant's folder, or a cycle).
  test('folder parent must exist and be editable by the caller', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const adminRoot = (await folders(request, adminToken)).find((f) => f.kind === 'private' && f.ownedByViewer && !f.parentFolderId)
    expect(adminRoot).toBeTruthy()
    const employeeToken = await getAuthToken(request, 'employee')
    const intoAdminRoot = await apiRequest(request, 'POST', '/api/reports/folders', {
      token: employeeToken,
      data: { parentFolderId: adminRoot!.id, kind: 'private', name: `qa-sec-018-hijack ${suffix()}` },
    })
    expect(intoAdminRoot.status(), "employee nesting a folder in the admin's private root").toBe(403)
    const missingParent = await apiRequest(request, 'POST', '/api/reports/folders', {
      token: employeeToken,
      data: { parentFolderId: '99999999-9999-4999-8999-999999999999', kind: 'private', name: `qa-sec-018-orphan ${suffix()}` },
    })
    expect([400, 404], 'folder with a missing parent').toContain(missingParent.status())

    const a = await apiRequest(request, 'POST', '/api/reports/folders', { token: employeeToken, data: { kind: 'private', name: `qa-sec-018-a ${suffix()}` } })
    expect(a.status()).toBe(201)
    const aId = (await json<{ id: string }>(a)).id
    const b = await apiRequest(request, 'POST', '/api/reports/folders', { token: employeeToken, data: { kind: 'private', parentFolderId: aId, name: `qa-sec-018-b ${suffix()}` } })
    expect(b.status()).toBe(201)
    const bId = (await json<{ id: string }>(b)).id
    const cycle = await apiRequest(request, 'PUT', '/api/reports/folders', { token: employeeToken, data: { id: aId, parentFolderId: bId } })
    if (cycle.status() === 200) {
      // keep the shared tree acyclic for other testers
      await apiRequest(request, 'PUT', '/api/reports/folders', { token: employeeToken, data: { id: aId, parentFolderId: null } })
    }
    expect([400, 409], 'moving a folder under its own child').toContain(cycle.status())
  })

  test('a forbidden dashboard tile reports forbidden without data', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const all = await folders(request, adminToken)
    const adminRoot = all.find((f) => f.kind === 'private' && f.ownedByViewer && !f.parentFolderId)!
    const publicRoot = all.find((f) => f.kind === 'public' && !f.parentFolderId)!
    const privateReport = await apiRequest(request, 'POST', '/api/reports/reports', {
      token: adminToken,
      data: {
        folderId: adminRoot.id,
        name: `qa-sec-018-private ${suffix()}`,
        type: 'flat_list',
        datasetId: 'customers.entities',
        definition: { type: 'flat_list', fields: ['id', 'display_name'], filters: [], sort: [] },
      },
    })
    expect(privateReport.status()).toBe(201)
    const privateId = (await json<{ id: string }>(privateReport)).id
    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token: adminToken,
      data: {
        folderId: publicRoot.id,
        name: `qa-sec-018-dash ${suffix()}`,
        layout: { tiles: [{ id: 't1', kind: 'report', reportId: privateId, x: 0, y: 0, w: 6, h: 4 }] },
      },
    })
    expect(dashboard.status()).toBe(201)
    const dashboardId = (await json<{ id: string }>(dashboard)).id
    const employeeToken = await getAuthToken(request, 'employee')
    const tile = await apiRequest(request, 'POST', `/api/reports/dashboards/${dashboardId}/tiles/t1/run`, { token: employeeToken, data: {} })
    expect(tile.status()).toBe(200)
    const body = await json<{ status: string; rows?: unknown[] }>(tile)
    expect(body.status).toBe('forbidden')
    expect(body.rows ?? []).toHaveLength(0)
  })
})
