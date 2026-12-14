import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-009: SQL aggregation engine (spec 2: `.ai/specs/2026-12-02-reports-sql-aggregation-engine.md`)
 * and the spec 1 builder items it replaced (F-A7, F-A8).
 *
 * Seeds a known set of deals tagged with a unique `source`, then checks every
 * aggregated report type against values computed from the seed:
 *  1. grouped measures (count, sum, avg, min, max, count_distinct) and summary
 *  2. date buckets (day / week / month / quarter / year, ISO weeks)
 *  3. ROLLUP subtotals and the grand total, hide details
 *  4. top N + "Other"
 *  5. preview equals run
 *  6. the same filter gives the same rows in an aggregate and in a flat list
 *  7. invalid aggregations are user errors (400), never 500
 */

type Row = Record<string, unknown>
type RunBody = { status?: string; rows?: Row[]; total?: number; meta?: Record<string, unknown> }
type Deal = { status: string; valueAmount?: number; valueCurrency: string; probability?: number; expectedCloseAt?: string }

const SEED: Deal[] = [
  { status: 'open', valueAmount: 100.1, valueCurrency: 'USD', probability: 10, expectedCloseAt: '2026-01-15T12:00:00Z' },
  { status: 'open', valueAmount: 200.2, valueCurrency: 'USD', probability: 20, expectedCloseAt: '2026-01-31T23:30:00Z' },
  { status: 'won', valueAmount: 300.3, valueCurrency: 'USD', probability: 30, expectedCloseAt: '2026-03-29T00:30:00Z' },
  { status: 'won', valueAmount: 400.4, valueCurrency: 'EUR', probability: 40, expectedCloseAt: '2026-03-31T22:30:00Z' },
  { status: 'lost', valueAmount: 0, valueCurrency: 'USD', probability: 0, expectedCloseAt: '2026-06-30T23:00:00Z' },
  { status: 'lost', valueAmount: 50.05, valueCurrency: 'USD' },
  { status: 'open', valueAmount: 1000, valueCurrency: 'USD', probability: 90, expectedCloseAt: '2026-12-28T10:00:00Z' },
  { status: 'won', valueAmount: 999.99, valueCurrency: 'USD', probability: 100, expectedCloseAt: '2027-01-01T00:30:00Z' },
  { status: 'open', valueAmount: 0.1, valueCurrency: 'USD', probability: 50, expectedCloseAt: '2026-10-25T00:30:00Z' },
  { status: 'open', valueAmount: 0.2, valueCurrency: 'USD', probability: 50, expectedCloseAt: '2026-10-25T01:30:00Z' },
  { status: 'open', valueCurrency: 'USD', probability: 5 },
  { status: 'won', valueAmount: 12345678.91, valueCurrency: 'USD', probability: 75, expectedCloseAt: '2026-05-10T12:00:00Z' },
]

const cents = (value: unknown): number => Math.round(Number(value) * 100)
const sumCents = (deals: Deal[]): number => deals.reduce((acc, deal) => acc + Math.round((deal.valueAmount ?? 0) * 100), 0)

type Ctx = { request: APIRequestContext; token: string; folderId: string; source: string; reportIds: string[] }

async function preview(ctx: Ctx, definition: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const response = await apiRequest(ctx.request, 'POST', '/api/reports/preview', {
    token: ctx.token,
    data: { datasetId: 'customers.deals', definition, ...extra },
  })
  return { status: response.status(), body: (await response.json().catch(() => ({}))) as RunBody }
}

async function createReport(ctx: Ctx, name: string, definition: Record<string, unknown>) {
  const response = await apiRequest(ctx.request, 'POST', '/api/reports/reports', {
    token: ctx.token,
    data: { folderId: ctx.folderId, name: `TC009 ${name} ${ctx.source}`, type: definition.type, datasetId: 'customers.deals', definition },
  })
  expect(response.status(), `create ${name}: ${await response.text()}`).toBe(201)
  const id = ((await response.json()) as { id: string }).id
  ctx.reportIds.push(id)
  return id
}

async function runReport(ctx: Ctx, id: string, body: Record<string, unknown> = {}) {
  const response = await apiRequest(ctx.request, 'POST', `/api/reports/reports/${id}/run`, { token: ctx.token, data: { mode: 'sync', ...body } })
  return { status: response.status(), body: (await response.json().catch(() => ({}))) as RunBody }
}

test.describe('TC-REPORTS-009: SQL aggregation engine', () => {
  test.describe.configure({ timeout: 120_000, retries: 0 })
  const ctx = {} as Ctx
  const dealIds: string[] = []

  test.beforeAll(async () => {
    // Own context: the `request` fixture of beforeAll cannot be reused inside tests.
    const request = await playwrightRequest.newContext({ baseURL: process.env.BASE_URL || 'http://localhost:3000' })
    ctx.request = request
    ctx.token = await getAuthToken(request)
    ctx.source = `qa-builder-009-${Date.now().toString(36)}`
    ctx.reportIds = []
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token: ctx.token })
    const items = ((await folders.json()) as { items: Array<{ id: string; kind: string; ownedByViewer?: boolean }> }).items
    const root = items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)
    expect(root, 'admin has a My Reports root').toBeTruthy()
    ctx.folderId = root!.id
    for (const [index, deal] of SEED.entries()) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token: ctx.token,
        data: { title: `TC009 deal ${index}`, source: ctx.source, ...deal },
      })
      expect(response.ok(), `seed deal ${index}`).toBe(true)
      const body = (await response.json()) as { id?: string; dealId?: string }
      dealIds.push((body.id ?? body.dealId) as string)
    }
  })

  test.afterAll(async () => {
    const request = ctx.request
    for (const id of ctx.reportIds) await deleteEntityByBody(request, ctx.token, '/api/reports/reports', id)
    for (const id of dealIds) await deleteEntityByBody(request, ctx.token, '/api/customers/deals', id)
    await request.dispose()
  })

  const SRC = () => ({ kind: 'literal', field: 'source', op: 'eq', value: ctx.source })

  test('grouped and summary measures match the seed', async () => {
    const definition = {
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [
        { field: 'id', aggregation: 'count', alias: 'n' },
        { field: 'value_amount', aggregation: 'sum', alias: 'sum_v' },
        { field: 'value_amount', aggregation: 'avg', alias: 'avg_v' },
        { field: 'value_amount', aggregation: 'min', alias: 'min_v' },
        { field: 'value_amount', aggregation: 'max', alias: 'max_v' },
        { field: 'value_currency', aggregation: 'count_distinct', alias: 'ccy' },
      ],
      filters: [SRC()],
      sort: [],
    }
    const id = await createReport(ctx, 'grouped', definition)
    const run = await runReport(ctx, id)
    expect(run.status).toBe(200)
    for (const status of ['open', 'won', 'lost']) {
      const deals = SEED.filter((deal) => deal.status === status)
      const valued = deals.filter((deal) => deal.valueAmount !== undefined)
      const row = run.body.rows!.find((entry) => entry.status === status)!
      expect(row, `group ${status}`).toBeTruthy()
      expect(row.n).toBe(deals.length)
      expect(cents(row.sum_v)).toBe(sumCents(deals))
      expect(Number(row.avg_v)).toBeCloseTo(sumCents(valued) / 100 / valued.length, 6)
      expect(Number(row.min_v)).toBeCloseTo(Math.min(...valued.map((deal) => deal.valueAmount!)), 6)
      expect(Number(row.max_v)).toBeCloseTo(Math.max(...valued.map((deal) => deal.valueAmount!)), 6)
      expect(row.ccy).toBe(new Set(deals.map((deal) => deal.valueCurrency)).size)
    }
    expect(run.body.meta?.mixedCurrencyColumns).toEqual(expect.arrayContaining(['sum_v']))

    const summary = await preview(ctx, { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'n' }, { field: 'value_amount', aggregation: 'sum', alias: 'v' }], filters: [SRC()] })
    expect(summary.status).toBe(200)
    expect(summary.body.rows![0].n).toBe(SEED.length)
    expect(cents(summary.body.rows![0].v)).toBe(sumCents(SEED))
  })

  test('date buckets in UTC with ISO weeks', async () => {
    const bucket = async (granularity: string) => {
      const out = await preview(ctx, {
        type: 'grouped',
        fields: ['expected_close_at'],
        groupBy: ['expected_close_at'],
        granularity: { expected_close_at: granularity },
        measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
        filters: [SRC()],
        sort: [],
      }, { limit: 100 })
      expect(out.status).toBe(200)
      return Object.fromEntries(out.body.rows!.map((row) => [String(row.expected_close_at), row.n]))
    }
    expect(await bucket('quarter')).toEqual({ '2026-01-01': 4, '2026-04-01': 2, '2026-10-01': 3, '2027-01-01': 1, null: 2 })
    expect(await bucket('month')).toMatchObject({ '2026-01-01': 2, '2026-03-01': 2, '2026-10-01': 2, '2026-12-01': 1, '2027-01-01': 1 })
    const weeks = await bucket('week')
    expect(weeks['2026-12-28'], '2026-12-28 and 2027-01-01 share ISO week 53').toBe(2)
    expect(await bucket('year')).toEqual({ '2026-01-01': 9, '2027-01-01': 1, null: 2 })
  })

  test('ROLLUP subtotals, grand total and hide details', async () => {
    const base = {
      type: 'grouped',
      fields: ['status', 'value_currency'],
      groupBy: ['status', 'value_currency'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
    }
    const full = await preview(ctx, { ...base, showSubtotals: true, showGrandTotal: true }, { limit: 100 })
    expect(full.status).toBe(200)
    const grand = full.body.rows!.find((row) => row._level === -1)
    expect(grand?.n).toBe(SEED.length)
    const wonSubtotal = full.body.rows!.find((row) => row._level === 1 && row.status === 'won')
    expect(wonSubtotal?.n).toBe(SEED.filter((deal) => deal.status === 'won').length)
    const hidden = await preview(ctx, { ...base, showSubtotals: true, showGrandTotal: true, subtotalsOnly: true }, { limit: 100 })
    expect(hidden.body.rows!.every((row) => row._level !== 0)).toBe(true)
  })

  test('ROLLUP over a currency group key flags the mixed-currency subtotal', async () => {
    const out = await preview(ctx, {
      type: 'grouped',
      fields: ['status', 'value_currency'],
      groupBy: ['status', 'value_currency'],
      measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [SRC()],
      sort: [],
      showSubtotals: true,
      showGrandTotal: true,
    }, { limit: 100 })
    expect(out.status).toBe(200)
    const wonSubtotal = out.body.rows!.find((row) => row._level === 1 && row.status === 'won')
    expect(wonSubtotal, 'won subtotal row').toBeTruthy()
    // The won subtotal adds 400.40 EUR to USD amounts: either it is flagged or not summed.
    expect(out.body.meta?.mixedCurrencyColumns ?? [], 'mixed-currency subtotal must be flagged').toContain('v')
  })

  test('top N with Other (grouped, ranked by the sort measure)', async () => {
    const id = await createReport(ctx, 'top3', {
      type: 'grouped',
      fields: ['probability'],
      groupBy: ['probability'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }, { field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [SRC()],
      sort: [{ field: 'v', dir: 'desc' }],
      limit: 3,
      otherBucket: true,
    })
    const run = await runReport(ctx, id)
    expect(run.status).toBe(200)
    const rows = run.body.rows!
    expect(rows.slice(0, 3).map((row) => row.probability)).toEqual([75, 90, 100])
    const other = rows.find((row) => row._other === true)
    expect(other?.n).toBe(SEED.length - 3)
    expect(cents(other?.v)).toBe(sumCents(SEED) - cents(12345678.91) - cents(1000) - cents(999.99))
  })

  test('chart top N with Other keeps the largest groups', async () => {
    const id = await createReport(ctx, 'chart top3', {
      type: 'chart',
      chart: { type: 'bar', xField: 'probability', yFields: ['v'] },
      measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [SRC()],
      limit: 3,
      otherBucket: true,
    })
    const run = await runReport(ctx, id)
    expect(run.status).toBe(200)
    const kept = run.body.rows!.filter((row) => row._other !== true).map((row) => row.probability)
    expect(kept.sort()).toEqual([100, 75, 90].sort())
  })

  test('preview of a top-N report equals the run', async () => {
    const definition = {
      type: 'grouped',
      fields: ['probability'],
      groupBy: ['probability'],
      measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [SRC()],
      sort: [{ field: 'v', dir: 'desc' }],
      limit: 3,
      otherBucket: true,
    }
    const id = await createReport(ctx, 'preview vs run', definition)
    const run = await runReport(ctx, id)
    const pre = await preview(ctx, definition)
    expect(pre.status).toBe(200)
    expect(pre.body.rows).toEqual(run.body.rows)
  })

  test('grand total survives a group limit', async () => {
    const id = await createReport(ctx, 'limit grand', {
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
      limit: 2,
      showGrandTotal: true,
    })
    const run = await runReport(ctx, id)
    expect(run.status).toBe(200)
    expect(run.body.rows!.find((row) => row._level === -1)?.n).toBe(SEED.length)
  })

  test('pivot date columns are in chronological order', async () => {
    const out = await preview(ctx, {
      type: 'pivot',
      rows: ['status'],
      cols: ['expected_close_at'],
      granularity: { expected_close_at: 'quarter' },
      value: { field: 'value_amount', aggregation: 'sum', alias: 'v' },
      filters: [SRC()],
    }, { limit: 100 })
    expect(out.status).toBe(200)
    const columns = ((out.body.meta?.fields as string[]) ?? []).filter((key) => key !== 'status' && key !== '∅')
    expect(columns).toEqual([...columns].sort())
  })

  test('a ne filter returns the same rows in an aggregate and in a flat list', async () => {
    const ne = { kind: 'literal', field: 'probability', op: 'ne', value: 50 }
    const summary = await preview(ctx, { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [SRC(), ne] })
    const flat = await preview(ctx, { type: 'flat_list', fields: ['id'], filters: [SRC(), ne], sort: [] }, { limit: 100 })
    expect(summary.status).toBe(200)
    expect(flat.status).toBe(200)
    expect(summary.body.rows![0].n).toBe(flat.body.total)
  })

  test('invalid aggregations and filter values are 400, not 500', async () => {
    const group = (over: Record<string, unknown>) => ({
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
      ...over,
    })
    const cases: Record<string, Record<string, unknown>> = {
      'sum over an enum': group({ measures: [{ field: 'status', aggregation: 'sum', alias: 'v' }] }),
      'avg over a datetime': group({ measures: [{ field: 'expected_close_at', aggregation: 'avg', alias: 'v' }] }),
      'gt text on an integer': group({ filters: [SRC(), { kind: 'literal', field: 'probability', op: 'gt', value: 'abc' }] }),
      'custom date range with garbage': group({ filters: [SRC(), { kind: 'date_range', field: 'expected_close_at', token: 'custom', from: 'garbage', to: 'x' }] }),
    }
    for (const [label, definition] of Object.entries(cases)) {
      const out = await preview(ctx, definition)
      expect(out.status, label).toBe(400)
    }
  })
})
