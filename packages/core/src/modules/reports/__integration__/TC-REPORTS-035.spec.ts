import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-035: engine corner cases (API only).
 *
 *  1. `count_distinct` ignores NULL (SQL semantics), `count` does not.
 *  2. NOT over a non-invertible operator (`contains`) is refused at run time, not only at save.
 *  3. An OR group with a child bound to an unset optional parameter is dropped; AND siblings stay.
 *  4. Value buckets compare as text: `10` and `'30'` both match an integer field.
 *  5. `subtotalsOnly` needs 2+ group keys: with one key the detail rows stay.
 *  6. Drilling a subtotal row on its key prefix returns exactly that subtotal's records.
 *  7. Metric "same period last year" moves 29 Feb to 28 Feb (and not to 1 Mar).
 *  8. Distinct values refuse date and encrypted fields.
 *  9. A dashboard whose run-as user was deleted answers 409 `run_as_user_invalid`.
 *
 * Not covered live (no core dataset can reach them): non-numeric custom-field
 * values counted as NULL (no dataset declares a custom field), distinct values
 * on a JSON field (no dataset exposes one), and a join or cross filter to an
 * entity with a `*.querying` subscriber (only `staff.time_entries` has one and
 * nothing joins to it). Those stay with the unit tests.
 */

type Row = Record<string, unknown>
type RunBody = { status?: string; rows?: Row[]; total?: number; error?: { code?: string } | string; metric?: { value: number | null; previous: number | null; comparisonAvailable: boolean } }

type Ctx = { request: APIRequestContext; admin: string; folderId: string; source: string }

const DEALS = [
  { key: 'won-a', status: 'won', pipelineStage: 'qa-alpha', probability: 10, valueAmount: 100, expectedCloseAt: '2028-02-29T12:00:00Z' },
  { key: 'won-b', status: 'won', pipelineStage: 'qa-beta', probability: 30, valueAmount: 200, expectedCloseAt: '2027-02-28T09:00:00Z' },
  { key: 'open-a', status: 'open', pipelineStage: 'qa-beta', probability: 30, valueAmount: 300, expectedCloseAt: '2027-02-28T20:00:00Z' },
  { key: 'open-b', status: 'open', valueAmount: 400, expectedCloseAt: '2027-03-01T08:00:00Z' },
  { key: 'lost-a', status: 'lost', probability: 50, valueAmount: 500 },
]

test.describe('TC-REPORTS-035: engine corner cases', () => {
  test.describe.configure({ timeout: 120_000, retries: 0 })
  const ctx = {} as Ctx
  const dealIds: string[] = []
  const cleanup: Array<{ path: string; id: string }> = []

  const SRC = () => ({ kind: 'literal', field: 'source', op: 'eq', value: ctx.source })

  async function preview(definition: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const response = await apiRequest(ctx.request, 'POST', '/api/reports/preview', {
      token: ctx.admin,
      data: { datasetId: 'customers.deals', definition, ...extra },
    })
    return { status: response.status(), body: (await response.json().catch(() => ({}))) as RunBody }
  }

  async function createReport(name: string, definition: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const response = await apiRequest(ctx.request, 'POST', '/api/reports/reports', {
      token: ctx.admin,
      data: { folderId: ctx.folderId, name: `TC035 ${name} ${ctx.source}`, type: definition.type, datasetId: 'customers.deals', definition, ...extra },
    })
    expect(response.status(), `report ${name}: ${await response.text()}`).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    cleanup.push({ path: '/api/reports/reports', id })
    return id
  }

  async function createDashboard(name: string, tiles: unknown[]) {
    const response = await apiRequest(ctx.request, 'POST', '/api/reports/dashboards', {
      token: ctx.admin,
      data: { folderId: ctx.folderId, name: `TC035 ${name} ${ctx.source}`, layout: { tiles } },
    })
    expect(response.status(), `dashboard ${name}: ${await response.text()}`).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    cleanup.push({ path: '/api/reports/dashboards', id })
    return id
  }

  async function runTile(dashboardId: string, tileId: string) {
    const response = await apiRequest(ctx.request, 'POST', `/api/reports/dashboards/${dashboardId}/tiles/${tileId}/run`, { token: ctx.admin, data: { tier: 'run' } })
    return { status: response.status(), body: (await response.json().catch(() => ({}))) as RunBody }
  }

  test.beforeAll(async () => {
    const request = await playwrightRequest.newContext({ baseURL: process.env.BASE_URL || 'http://localhost:3000' })
    ctx.request = request
    ctx.admin = await getAuthToken(request, 'admin')
    ctx.source = `qa-engine-035-${Date.now().toString(36)}`
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token: ctx.admin })
    const items = ((await folders.json()) as { items: Array<{ id: string; kind: string; ownedByViewer?: boolean }> }).items
    ctx.folderId = items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id
    for (const deal of DEALS) {
      const { key, ...data } = deal
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token: ctx.admin,
        data: { title: `TC035 ${key}`, source: ctx.source, valueCurrency: 'USD', ...data },
      })
      expect(response.ok(), `deal ${key}: ${await response.text()}`).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
  })

  test.afterAll(async () => {
    for (const entry of cleanup.reverse()) await deleteEntityByBody(ctx.request, ctx.admin, entry.path, entry.id)
    for (const id of dealIds) await deleteEntityByBody(ctx.request, ctx.admin, '/api/customers/deals', id)
    await ctx.request.dispose()
  })

  test('count_distinct ignores NULL, count does not', async () => {
    const out = await preview({
      type: 'summary',
      measures: [
        { field: 'id', aggregation: 'count', alias: 'n' },
        { field: 'pipeline_stage', aggregation: 'count_distinct', alias: 'distinct_stage' },
      ],
      filters: [SRC()],
    })
    expect(out.status, JSON.stringify(out.body)).toBe(200)
    expect(Number(out.body.rows![0].n)).toBe(5)
    // Two deals have no stage; the old in-memory aggregator counted NULL as a third value.
    const stages = await preview({ type: 'flat_list', fields: ['id', 'pipeline_stage'], filters: [SRC()], sort: [] }, { limit: 100 })
    const nulls = stages.body.rows!.filter((row) => row.pipeline_stage === null || row.pipeline_stage === undefined).length
    expect(nulls, 'deals without a stage').toBe(2)
    expect(Number(out.body.rows![0].distinct_stage)).toBe(2)
  })

  test('NOT over contains is refused at run time; NOT over eq runs', async () => {
    const summary = (filters: unknown[], filterLogic: string) => preview({
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters,
      filterLogic,
    })
    const refused = await summary([SRC(), { kind: 'literal', field: 'title', op: 'contains', value: 'won' }], '1 AND NOT 2')
    expect(refused.status, JSON.stringify(refused.body)).toBe(400)
    const inverted = await summary([SRC(), { kind: 'literal', field: 'status', op: 'eq', value: 'won' }], '1 AND NOT 2')
    expect(inverted.status).toBe(200)
    expect(Number(inverted.body.rows![0].n)).toBe(3)
  })

  test('an OR group with an unset optional parameter is dropped; AND siblings stay', async () => {
    const definition = {
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [
        SRC(),
        { kind: 'literal', field: 'status', op: 'eq', value: 'won' },
        { kind: 'parameter', field: 'probability', op: 'eq', parameter: 'p' },
      ],
      filterLogic: '1 AND (2 OR 3)',
    }
    const parameters = [{ key: 'p', kind: 'number' }]
    const unset = await preview(definition, { parameters, params: {} })
    expect(unset.status, JSON.stringify(unset.body)).toBe(200)
    // Group unconstrained: every deal of this source, not only the won ones.
    expect(Number(unset.body.rows![0].n)).toBe(5)
    // Set: won (won-a, won-b) OR probability 30 (won-b, open-a).
    const set = await preview(definition, { parameters, params: { p: 30 } })
    expect(set.status, JSON.stringify(set.body)).toBe(200)
    expect(Number(set.body.rows![0].n)).toBe(3)
  })

  test('value buckets compare as text', async () => {
    const out = await preview({
      type: 'grouped',
      fields: ['band'],
      groupBy: ['band'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
      buckets: [{ alias: 'band', field: 'probability', kind: 'values', groups: [{ label: 'low', values: [10, '30'] }], otherLabel: 'other' }],
    })
    expect(out.status, JSON.stringify(out.body)).toBe(200)
    expect(Object.fromEntries(out.body.rows!.map((row) => [row.band, Number(row.n)]))).toEqual({ low: 3, other: 2 })
  })

  test('subtotalsOnly with one group key keeps the detail rows', async () => {
    const out = await preview({
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
      showSubtotals: true,
      showGrandTotal: true,
      subtotalsOnly: true,
    })
    expect(out.status, JSON.stringify(out.body)).toBe(200)
    const details = out.body.rows!.filter((row) => (row._level ?? 0) === 0)
    expect(details.map((row) => row.status).sort()).toEqual(['lost', 'open', 'won'])
  })

  test('drilling a subtotal row on its key prefix returns its records', async () => {
    const reportId = await createReport('drill prefix', {
      type: 'grouped',
      fields: ['status', 'probability'],
      groupBy: ['status', 'probability'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
      showSubtotals: true,
      showGrandTotal: true,
    })
    const run = async (data: Record<string, unknown>) => {
      const response = await apiRequest(ctx.request, 'POST', `/api/reports/reports/${reportId}/run`, { token: ctx.admin, data: { mode: 'sync', ...data } })
      return { status: response.status(), body: (await response.json()) as RunBody }
    }
    const groups = await run({})
    expect(groups.status).toBe(200)
    const subtotals = groups.body.rows!.filter((row) => row._level === 1)
    expect(subtotals.map((row) => row.status).sort()).toEqual(['lost', 'open', 'won'])
    for (const subtotal of subtotals) {
      // Same rule as `drillFiltersForRow`: a level-1 row drills on the first key only.
      const records = await run({ drill: [{ field: 'status', op: 'eq', value: subtotal.status }], records: true, pageSize: 100 })
      expect(records.status).toBe(200)
      expect(records.body.total, `records of ${String(subtotal.status)}`).toBe(Number(subtotal.n))
    }
  })

  test('same period last year shifts 29 Feb to 28 Feb', async () => {
    const reportId = await createReport('leap metric', {
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC(), { kind: 'literal', field: 'expected_close_at', op: 'between', value: { from: '2028-02-29T00:00:00.000Z', to: '2028-02-29T23:59:59.999Z' } }],
    })
    const dashboardId = await createDashboard('leap', [
      { id: 'm', kind: 'metric', reportId, x: 0, y: 0, w: 3, h: 2, metric: { measure: 'n', comparison: 'same_period_last_year' } },
    ])
    const tile = await runTile(dashboardId, 'm')
    expect(tile.status, JSON.stringify(tile.body)).toBe(200)
    expect(tile.body.metric?.value).toBe(1)
    expect(tile.body.metric?.comparisonAvailable).toBe(true)
    // 2027-02-28 holds two deals; 2027-03-01 (one more deal) must stay outside.
    expect(tile.body.metric?.previous).toBe(2)
  })

  test('distinct values refuse date and encrypted fields', async () => {
    const dateField = await apiRequest(ctx.request, 'GET', '/api/reports/datasets/customers.deals/values?field=expected_close_at', { token: ctx.admin })
    expect(dateField.status()).toBe(400)
    expect(((await dateField.json()) as { error: { code: string } }).error.code).toBe('field_not_groupable')
    const encrypted = await apiRequest(ctx.request, 'GET', '/api/reports/datasets/customers.entities/values?field=display_name', { token: ctx.admin })
    expect(encrypted.status()).toBe(400)
    expect(((await encrypted.json()) as { error: { code: string } }).error.code).toBe('field_not_aggregatable')
    const plain = await apiRequest(ctx.request, 'GET', '/api/reports/datasets/customers.deals/values?field=status', { token: ctx.admin })
    expect(plain.status()).toBe(200)
  })

  test('a deleted run-as user makes the tiles answer 409 run_as_user_invalid', async () => {
    const token = ctx.admin
    const payload = JSON.parse(Buffer.from(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as { orgId: string }
    const email = `qa-engine-035-${Date.now().toString(36)}@acme.test`
    const user = await apiRequest(ctx.request, 'POST', '/api/auth/users', {
      token,
      data: { email, name: 'qa-engine-035 run-as', password: 'Secret123!qa', organizationId: payload.orgId, roles: ['admin'] },
    })
    expect(user.status(), await user.text()).toBe(201)
    const runAsUserId = ((await user.json()) as { id: string }).id
    let userDeleted = false
    try {
      const reportId = await createReport('run-as', { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [SRC()] })
      const dashboardId = await createDashboard('run-as', [{ id: 'r', kind: 'report', reportId, x: 0, y: 0, w: 6, h: 4 }])
      const set = await apiRequest(ctx.request, 'PUT', `/api/reports/dashboards/${dashboardId}/run-as`, { token, data: { mode: 'specified_user', runAsUserId } })
      expect(set.status(), await set.text()).toBe(200)
      const before = await runTile(dashboardId, 'r')
      expect(before.status, JSON.stringify(before.body)).toBe(200)

      const removed = await apiRequest(ctx.request, 'DELETE', '/api/auth/users', { token, data: { id: runAsUserId } })
      expect(removed.ok(), await removed.text()).toBe(true)
      userDeleted = true

      const after = await runTile(dashboardId, 'r')
      expect(after.status, JSON.stringify(after.body)).toBe(409)
      expect((after.body.error as { code?: string } | undefined)?.code).toBe('run_as_user_invalid')
    } finally {
      if (!userDeleted) await deleteEntityByBody(ctx.request, token, '/api/auth/users', runAsUserId)
    }
  })
})
