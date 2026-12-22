import { test, expect, request as playwrightRequest, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody, deleteEntityIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-010: authoring parity (spec 7: `.ai/specs/2026-12-02-reports-authoring-parity.md`).
 *
 *  1. Filter logic: OR, nesting, NOT, invalid logic strings (400 with a reason)
 *  2. Relative dates (today / start_of_quarter / start_of_year with offsets)
 *  3. Executed many-to-one joins and cross filters (with / without, sub-filters)
 *  4. Buckets, row formulas, summary formulas, `/api/reports/formulas/validate`
 *  5. Drill-down "Show records" returns exactly the rows of the group
 *  6. Field ACL holds for computed fields (an alias may not shadow a hidden field)
 *  7. Save-time validation matches run-time validation
 */

type Row = Record<string, unknown>
type RunBody = { status?: string; rows?: Row[]; total?: number; meta?: Record<string, unknown>; error?: { code?: string } }

type Ctx = { request: APIRequestContext; admin: string; employee: string; folderId: string; source: string; reportIds: string[] }

const DEALS = [
  { key: 'open-a', status: 'open', valueAmount: 100, probability: 10, expectedCloseAt: '2026-01-15T12:00:00Z' },
  { key: 'won-a', status: 'won', valueAmount: 300, probability: 30, expectedCloseAt: '2026-05-10T12:00:00Z' },
  { key: 'won-b', status: 'won', valueAmount: 900, probability: 90, expectedCloseAt: '2027-01-10T12:00:00Z' },
  { key: 'lost-a', status: 'lost', valueAmount: 50, expectedCloseAt: '2026-06-30T12:00:00Z' },
  { key: 'lost-b', status: 'lost', valueAmount: 0, probability: 50 },
]

async function preview(ctx: Ctx, datasetId: string, definition: Record<string, unknown>, user: 'admin' | 'employee' = 'admin', extra: Record<string, unknown> = {}) {
  const response = await apiRequest(ctx.request, 'POST', '/api/reports/preview', {
    token: user === 'admin' ? ctx.admin : ctx.employee,
    data: { datasetId, definition, ...extra },
  })
  return { status: response.status(), body: (await response.json().catch(() => ({}))) as RunBody }
}

async function create(ctx: Ctx, datasetId: string, name: string, definition: Record<string, unknown>, type = definition.type) {
  const response = await apiRequest(ctx.request, 'POST', '/api/reports/reports', {
    token: ctx.admin,
    data: { folderId: ctx.folderId, name: `TC010 ${name} ${ctx.source}`, type, datasetId, definition },
  })
  const body = (await response.json().catch(() => ({}))) as { id?: string }
  if (body.id) ctx.reportIds.push(body.id)
  return { status: response.status(), id: body.id ?? null, body }
}

async function run(ctx: Ctx, id: string, data: Record<string, unknown> = {}) {
  const response = await apiRequest(ctx.request, 'POST', `/api/reports/reports/${id}/run`, { token: ctx.admin, data: { mode: 'sync', ...data } })
  return { status: response.status(), body: (await response.json().catch(() => ({}))) as RunBody }
}

test.describe('TC-REPORTS-010: authoring parity', () => {
  test.describe.configure({ timeout: 120_000, retries: 0 })
  const ctx = {} as Ctx
  const dealIds: Record<string, string> = {}
  const companyIds: Record<string, string> = {}
  const orderIds: string[] = []

  test.beforeAll(async () => {
    // Own context: the `request` fixture of beforeAll cannot be reused inside tests.
    const request = await playwrightRequest.newContext({ baseURL: process.env.BASE_URL || 'http://localhost:3000' })
    ctx.request = request
    ctx.admin = await getAuthToken(request, 'admin')
    ctx.employee = await getAuthToken(request, 'employee')
    ctx.source = `qa-builder-010-${Date.now().toString(36)}`
    ctx.reportIds = []
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token: ctx.admin })
    const items = ((await folders.json()) as { items: Array<{ id: string; kind: string; ownedByViewer?: boolean }> }).items
    ctx.folderId = items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id

    for (const [key, extra] of Object.entries({
      withDeals: {},
      without: {},
      lostOnly: {},
      pii: { primaryEmail: `${Date.now().toString(36)}.pii@example.com`, primaryPhone: '+48 600 100 200' },
    })) {
      const response = await apiRequest(request, 'POST', '/api/customers/companies', {
        token: ctx.admin,
        data: { displayName: `TC010 ${key} ${ctx.source}`, source: ctx.source, ...extra },
      })
      expect(response.ok(), `company ${key}`).toBe(true)
      companyIds[key] = ((await response.json()) as { id: string }).id
    }
    for (const deal of DEALS) {
      const { key, ...data } = deal
      const companyId = key === 'lost-a' ? companyIds.lostOnly : key.startsWith('lost') ? undefined : companyIds.withDeals
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token: ctx.admin,
        data: { title: `TC010 ${key}`, source: ctx.source, valueCurrency: 'USD', ...data, ...(companyId ? { companyIds: [companyId] } : {}) },
      })
      expect(response.ok(), `deal ${key}`).toBe(true)
      dealIds[key] = ((await response.json()) as { id: string }).id
    }
    for (const [companyKey, price] of [['withDeals', 100], ['withDeals', 250], ['without', 40], [null, 10]] as const) {
      const response = await apiRequest(request, 'POST', '/api/sales/orders', {
        token: ctx.admin,
        data: {
          currencyCode: 'USD',
          externalReference: ctx.source,
          ...(companyKey ? { customerEntityId: companyIds[companyKey] } : {}),
          lines: [{ currencyCode: 'USD', quantity: 1, name: `TC010 line ${price}`, unitPriceNet: price, unitPriceGross: price }],
        },
      })
      expect(response.ok(), `order ${price}`).toBe(true)
      orderIds.push(((await response.json()) as { id: string }).id)
    }
  })

  test.afterAll(async () => {
    const request = ctx.request
    for (const id of ctx.reportIds) await deleteEntityByBody(request, ctx.admin, '/api/reports/reports', id)
    for (const id of orderIds) await deleteEntityByBody(request, ctx.admin, '/api/sales/orders', id)
    for (const id of Object.values(dealIds)) await deleteEntityByBody(request, ctx.admin, '/api/customers/deals', id)
    for (const id of Object.values(companyIds)) await deleteEntityIfExists(request, ctx.admin, '/api/customers/companies', id)
    await request.dispose()
  })

  const SRC = () => ({ kind: 'literal', field: 'source', op: 'eq', value: ctx.source })
  const count = async (filters: unknown[], filterLogic?: string) => {
    const out = await preview(ctx, 'customers.deals', { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters, ...(filterLogic ? { filterLogic } : {}) })
    return { status: out.status, n: out.body.rows?.[0]?.n, body: out.body }
  }

  test('filter logic: OR, nesting, NOT and invalid strings', async () => {
    const won = { kind: 'literal', field: 'status', op: 'eq', value: 'won' }
    const lost = { kind: 'literal', field: 'status', op: 'eq', value: 'lost' }
    const big = { kind: 'literal', field: 'value_amount', op: 'gte', value: 200 }
    expect((await count([SRC(), won, lost], '1 AND (2 OR 3)')).n).toBe(4)
    expect((await count([SRC(), won, lost, big], '1 AND (2 OR (3 AND 4))')).n).toBe(2)
    expect((await count([SRC(), won, lost], '1 AND NOT (2 OR 3)')).n).toBe(1)
    for (const logic of ['(1 AND 2', '1 AND 2)', '1 AND 3', '1 && 2', '1 2', '1 AND 2 OR', '((((((1 AND 2))))))']) {
      expect((await count([SRC(), won], logic)).status, logic).toBe(400)
    }
    const flat = await preview(ctx, 'customers.deals', { type: 'flat_list', fields: ['id'], filters: [SRC(), won, lost], filterLogic: '1 AND (2 OR 3)', sort: [] })
    expect(flat.body.total).toBe(4)
  })

  test('save rejects filter logic that can never run', async () => {
    const created = await create(ctx, 'customers.deals', 'not contains', {
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC(), { kind: 'literal', field: 'value_currency', op: 'contains', value: 'U' }],
      filterLogic: '1 AND NOT 2',
    })
    expect(created.status).toBe(400)
  })

  test('relative dates resolve against today', async () => {
    const rel = (op: string, anchor: string, offset?: number, unit?: string) => ({ kind: 'relative_date', field: 'expected_close_at', op, anchor, ...(offset !== undefined ? { offset } : {}), ...(unit ? { unit } : {}) })
    const now = new Date()
    const dated = DEALS.filter((deal) => deal.expectedCloseAt).map((deal) => new Date(deal.expectedCloseAt!))
    const startOfToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
    const startOfYear = Date.UTC(now.getUTCFullYear(), 0, 1)
    const startOfNextYear = Date.UTC(now.getUTCFullYear() + 1, 0, 1)
    expect((await count([SRC(), rel('before', 'today', 0)])).n).toBe(dated.filter((d) => d.getTime() < startOfToday).length)
    expect((await count([SRC(), rel('on', 'start_of_year', 0)])).n).toBe(dated.filter((d) => d.getTime() >= startOfYear && d.getTime() < startOfNextYear).length)
    expect((await count([SRC(), rel('on', 'start_of_year', 1, 'year')])).n).toBe(dated.filter((d) => d.getTime() >= startOfNextYear).length)
  })

  test('executed joins and FK labels', async () => {
    const OSRC = { kind: 'literal', field: 'external_reference', op: 'eq', value: ctx.source }
    const grouped = await preview(ctx, 'sales.orders', {
      type: 'grouped',
      fields: ['customer_entity.kind'],
      groupBy: ['customer_entity.kind'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }, { field: 'grand_total_gross_amount', aggregation: 'sum', alias: 'v' }],
      filters: [OSRC],
      sort: [],
    })
    expect(grouped.status).toBe(200)
    expect(grouped.body.rows!.find((row) => row['customer_entity.kind'] === 'company')?.n).toBe(3)
    expect(Number(grouped.body.rows!.find((row) => row['customer_entity.kind'] === null)?.v)).toBe(10)
    const byFk = await preview(ctx, 'sales.orders', {
      type: 'grouped',
      fields: ['customer_entity_id'],
      groupBy: ['customer_entity_id'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [OSRC],
      sort: [],
    })
    const labels = (byFk.body.meta?.fkLabels ?? {}) as Record<string, string>
    expect(labels[companyIds.withDeals]).toContain('TC010 withDeals')
  })

  test('cross filters: with / without related deals', async () => {
    const CSRC = { kind: 'literal', field: 'source', op: 'eq', value: ctx.source }
    const ids = async (crossFilters: unknown[]) => {
      const out = await preview(ctx, 'customers.entities', { type: 'flat_list', fields: ['id'], filters: [CSRC], sort: [], crossFilters }, 'admin', { limit: 100 })
      expect(out.status).toBe(200)
      return out.body.rows!.map((row) => row.id).sort()
    }
    expect(await ids([{ relation: 'company_deals', with: true }])).toEqual([companyIds.withDeals, companyIds.lostOnly].sort())
    expect(await ids([{ relation: 'company_deals', with: false }])).toEqual([companyIds.without, companyIds.pii].sort())
    expect(await ids([{ relation: 'company_deals', with: false, filters: [{ kind: 'literal', field: 'status', op: 'eq', value: 'won' }] }]))
      .toEqual([companyIds.lostOnly, companyIds.without, companyIds.pii].sort())
    const unknown = await preview(ctx, 'customers.entities', { type: 'flat_list', fields: ['id'], filters: [CSRC], sort: [], crossFilters: [{ relation: 'nope', with: true }] })
    expect(unknown.status).toBe(400)
  })

  test('buckets, row formulas and summary formulas', async () => {
    const buckets = await preview(ctx, 'customers.deals', {
      type: 'grouped',
      fields: ['size'],
      groupBy: ['size'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
      buckets: [{ alias: 'size', field: 'value_amount', kind: 'ranges', ranges: [{ upTo: 0, label: 'zero' }, { upTo: 100, label: 'small' }], otherLabel: 'large' }],
    })
    expect(Object.fromEntries(buckets.body.rows!.map((row) => [row.size, row.n]))).toEqual({ zero: 1, small: 2, large: 2 })

    const formulas = await preview(ctx, 'customers.deals', {
      type: 'flat_list',
      fields: ['id', 'weighted', 'div0'],
      filters: [SRC()],
      sort: [{ field: 'weighted', dir: 'desc' }],
      formulas: [
        { alias: 'weighted', expr: 'value_amount * probability / 100', kind: 'money' },
        { alias: 'div0', expr: 'value_amount / (probability - probability)', kind: 'number' },
      ],
    }, 'admin', { limit: 100 })
    expect(formulas.status).toBe(200)
    expect(Number(formulas.body.rows![0].weighted)).toBe(810)
    expect(formulas.body.rows!.every((row) => row.div0 === null)).toBe(true)

    const summary = await preview(ctx, 'customers.deals', {
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }, { field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [SRC()],
      sort: [],
      showGrandTotal: true,
      summaryFormulas: [{ alias: 'avg_v', expr: 'v / n', kind: 'number' }, { alias: 'zero', expr: 'v / (n - n)', kind: 'number' }],
    })
    const grand = summary.body.rows!.find((row) => row._level === -1)!
    expect(grand.avg_v).toBe(1350 / 5)
    expect(grand.zero).toBeNull()
  })

  test('preview rejects an invalid summary formula like save does', async () => {
    const definition = {
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      summaryFormulas: [{ alias: 'x', expr: 'nope * 2', kind: 'number' }],
    }
    expect((await create(ctx, 'customers.deals', 'bad summary formula', definition)).status).toBe(400)
    expect((await preview(ctx, 'customers.deals', definition)).status).toBe(400)
  })

  test('formula validation endpoint', async () => {
    const validate = async (expr: string, extra: Record<string, unknown> = {}) => {
      const response = await apiRequest(ctx.request, 'POST', '/api/reports/formulas/validate', {
        token: ctx.admin,
        data: { datasetId: 'customers.deals', expr, scope: 'row', ...extra },
      })
      expect(response.status()).toBe(200)
      return (await response.json()) as { ok: boolean; type?: string; error?: { reason: string } }
    }
    expect(await validate('value_amount * probability / 100')).toMatchObject({ ok: true, type: 'number' })
    expect(await validate('value_amount; DROP TABLE customer_deals')).toMatchObject({ ok: false, error: { reason: 'syntax' } })
    expect(await validate('pg_sleep(5)')).toMatchObject({ ok: false, error: { reason: 'unknown_function' } })
    expect(await validate("status = 1")).toMatchObject({ ok: false, error: { reason: 'type_mismatch' } })
    expect(await validate('nonexistent')).toMatchObject({ ok: false, error: { reason: 'unknown_identifier' } })
    expect(await validate('TODAY()', { scope: 'summary', measures: [] })).toMatchObject({ ok: false, error: { reason: 'not_allowed' } })
  })

  test('drill "Show records" returns the rows behind each group', async () => {
    const created = await create(ctx, 'customers.deals', 'drill', {
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC()],
      sort: [],
    })
    expect(created.status).toBe(201)
    const groups = await run(ctx, created.id!)
    for (const row of groups.body.rows!) {
      const records = await run(ctx, created.id!, { drill: [{ field: 'status', op: 'eq', value: row.status }], records: true, pageSize: 100 })
      expect(records.status).toBe(200)
      expect(records.body.total, `records of ${String(row.status)}`).toBe(row.n)
    }
  })

  test('drill "Show records" matches the group under a ne filter', async () => {
    const created = await create(ctx, 'customers.deals', 'drill ne', {
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [SRC(), { kind: 'literal', field: 'probability', op: 'ne', value: 50 }],
      sort: [],
    })
    const groups = await run(ctx, created.id!)
    // `ne` drops NULL rows in both engines (SQL `<>`), so no lost deal survives:
    // lost-a has no probability, lost-b has exactly 50.
    expect(groups.body.rows!.some((row) => row.status === 'lost')).toBe(false)
    expect(groups.body.rows!.length).toBeGreaterThan(0)
    for (const row of groups.body.rows!) {
      const records = await run(ctx, created.id!, { drill: [{ field: 'status', op: 'eq', value: row.status }], records: true, pageSize: 100 })
      expect(records.body.total, `records of ${String(row.status)}`).toBe(row.n)
    }
  })

  test('a computed alias cannot expose a field hidden by field ACL', async () => {
    const CSRC = { kind: 'literal', field: 'source', op: 'eq', value: ctx.source }
    const direct = await preview(ctx, 'customers.entities', { type: 'flat_list', fields: ['id', 'primary_email'], filters: [CSRC], sort: [] }, 'employee')
    expect(direct.status, 'control: employee may not read primary_email').toBe(403)
    const shadow = await preview(ctx, 'customers.entities', {
      type: 'flat_list',
      fields: ['id', 'primary_email', 'primary_phone'],
      filters: [CSRC],
      sort: [],
      formulas: [
        { alias: 'primary_email', expr: '1', kind: 'number' },
        { alias: 'primary_phone', expr: '1', kind: 'number' },
      ],
    }, 'employee')
    const leaked = (shadow.body.rows ?? []).some((row) => typeof row.primary_email === 'string' && row.primary_email.includes('@'))
    expect(leaked, 'hidden e-mail must not reach the employee').toBe(false)
    expect(shadow.status).toBe(400)
  })

  test('conditional formats are validated', async () => {
    const base = { type: 'flat_list', fields: ['id', 'value_amount'], filters: [SRC()], sort: [] }
    expect((await create(ctx, 'customers.deals', 'cf unknown column', { ...base, conditionalFormats: [{ column: 'nope', rules: [{ op: 'gt', value: 1, tone: 'success' }] }] })).status).toBe(400)
    expect((await create(ctx, 'customers.deals', 'cf bad between', { ...base, conditionalFormats: [{ column: 'value_amount', rules: [{ op: 'between', value: 5, tone: 'success' }] }] })).status).toBe(400)
  })

  test('report type always matches the definition type', async () => {
    const mismatched = await create(ctx, 'customers.deals', 'type mismatch', { type: 'flat_list', fields: ['id'], filters: [SRC()], sort: [] }, 'summary')
    expect(mismatched.status, 'create with type != definition.type is rejected').toBe(400)

    const flat = await create(ctx, 'customers.deals', 'retype', { type: 'flat_list', fields: ['id'], filters: [SRC()], sort: [] })
    const update = await apiRequest(ctx.request, 'PUT', '/api/reports/reports', {
      token: ctx.admin,
      data: { id: flat.id, definition: { type: 'grouped', fields: ['status'], groupBy: ['status'], measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [SRC()], sort: [] } },
    })
    expect(update.ok()).toBe(true)
    const listed = await apiRequest(ctx.request, 'GET', `/api/reports/reports?id=${flat.id}&pageSize=1`, { token: ctx.admin })
    const item = ((await listed.json()) as { items: Array<{ type: string; definition: { type: string } }> }).items[0]
    expect(item.type).toBe(item.definition.type)
  })
})
