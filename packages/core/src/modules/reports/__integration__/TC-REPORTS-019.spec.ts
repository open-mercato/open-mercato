import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

/**
 * TC-REPORTS-019: reports input validation (QA area "security-scale").
 *
 * Client input must answer 4xx with a structured error, never 500, and error bodies must
 * not leak SQL. Covers the run / preview / dashboards routes with malformed cursors, ids,
 * unknown fields, wrong value types, oversized lists and deep filter trees, plus the
 * encrypted-field `contains` filter that silently stops filtering.
 *
 *  - SEC-05 (fixed): malformed inputs used to reach Postgres or throw plain errors (500).
 *  - SEC-06 (fixed): `contains` with a short term on an encrypted field used to return every row;
 *    it now answers 400 `field_not_aggregatable`.
 */

const SQL_LEAK = /select |from "|syntax error|relation "|column "|invalid input syntax|kysely|knex|postgres/i
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId: string | null }

async function myRoot(request: APIRequestContext, token: string): Promise<string> {
  const res = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
  const items = ((await res.json()) as { items: FolderItem[] }).items
  const root = items.find((f) => f.kind === 'private' && f.ownedByViewer && !f.parentFolderId)
  expect(root).toBeTruthy()
  return root!.id
}

test.describe('TC-REPORTS-019: reports input validation', () => {
  test('validated bounds answer 400 (passing controls)', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const flat = { type: 'flat_list', fields: ['id'], filters: [], sort: [] }
    const cases: Array<[string, unknown]> = [
      ['definition.limit too big', { datasetId: 'customers.entities', definition: { ...flat, limit: 1e12 } }],
      ['definition.limit negative', { datasetId: 'customers.entities', definition: { ...flat, limit: -5 } }],
      ['preview limit > 100', { datasetId: 'customers.entities', definition: flat, limit: 1_000_000 }],
      ['filterLogic injection', { datasetId: 'customers.entities', definition: { ...flat, filters: [{ kind: 'literal', field: 'kind', op: 'eq', value: 'person' }], filterLogic: '1 OR 1=1' } }],
      ['formula with ;', { datasetId: 'customers.entities', definition: { ...flat, fields: ['id', 'f1'], formulas: [{ alias: 'f1', expr: '1); select pg_sleep(3); --', kind: 'number' }] } }],
      ['unknown aggregation', { datasetId: 'customers.entities', definition: { type: 'grouped', fields: ['kind'], groupBy: ['kind'], measures: [{ field: 'id', aggregation: 'pg_sleep' }], filters: [], sort: [] } }],
      ['bad granularity', { datasetId: 'customers.entities', definition: { type: 'grouped', fields: ['created_at'], groupBy: ['created_at'], granularity: { created_at: "month'); --" }, measures: [{ field: 'id', aggregation: 'count' }], filters: [], sort: [] } }],
      ['dataset id traversal', { datasetId: '../../etc/passwd', definition: flat }],
    ]
    for (const [label, data] of cases) {
      const res = await apiRequest(request, 'POST', '/api/reports/preview', { token, data })
      expect(res.status(), label).toBe(400)
    }
  })

  // SEC-05
  test('malformed input never answers 500', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const created = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId: await myRoot(request, token),
        name: `qa-sec-019 ${Date.now().toString(36)}`,
        type: 'flat_list',
        datasetId: 'customers.entities',
        definition: { type: 'flat_list', fields: ['id', 'display_name', 'created_at'], filters: [], sort: [{ field: 'created_at', dir: 'desc' }] },
      },
    })
    expect(created.status()).toBe(201)
    const reportId = ((await created.json()) as { id: string }).id
    const flat = (extra: Record<string, unknown> = {}) => ({ type: 'flat_list', fields: ['id', 'created_at'], filters: [], sort: [{ field: 'created_at', dir: 'desc' }], ...extra })
    let nested: unknown = { kind: 'literal', field: 'kind', op: 'eq', value: 'person' }
    for (let i = 0; i < 2000; i++) nested = { kind: 'group', logic: 'and', children: [nested] }
    const cases: Array<[string, string, string, unknown]> = [
      ['cursor with a non-date sort value', 'POST', `/api/reports/reports/${reportId}/run`, { cursor: b64({ v: ['not-a-date'], id: 'zzz', o: 0 }) }],
      ['cursor with a non-uuid id', 'POST', `/api/reports/reports/${reportId}/run`, { cursor: b64({ v: ['2026-01-01T00:00:00Z'], id: "x' OR 1=1 --", o: 0 }) }],
      ['preview cursor out of range date', 'POST', '/api/reports/preview', { datasetId: 'customers.entities', definition: flat(), cursor: b64({ v: ['2026-13-45T99:99'], id: 'not-uuid', o: 0 }) }],
      ['unknown field', 'POST', '/api/reports/preview', { datasetId: 'customers.entities', definition: flat({ fields: ['id', 'nonexistent_col'] }) }],
      ['date filter with text value', 'POST', '/api/reports/preview', { datasetId: 'customers.entities', definition: flat({ filters: [{ kind: 'literal', field: 'created_at', op: 'gt', value: 'abc' }] }) }],
      ['uuid filter with boolean', 'POST', '/api/reports/preview', { datasetId: 'customers.entities', definition: flat({ filters: [{ kind: 'literal', field: 'id', op: 'eq', value: true }] }) }],
      ['in list over the bind limit', 'POST', '/api/reports/preview', { datasetId: 'customers.entities', definition: flat({ filters: [{ kind: 'literal', field: 'id', op: 'in', value: Array.from({ length: 70_000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`) }] }) }],
      ['2000-deep filter tree', 'POST', '/api/reports/preview', { datasetId: 'customers.entities', definition: flat({ filters: [nested] }) }],
      ['custom date range garbage', 'POST', '/api/reports/preview', { datasetId: 'customers.entities', definition: flat({ filters: [{ kind: 'date_range', field: 'created_at', token: 'custom', from: 'garbage', to: '9999-99-99' }] }) }],
      ['non-uuid report id', 'POST', '/api/reports/reports/not-a-uuid/run', {}],
      ['non-uuid dashboard id', 'POST', '/api/reports/dashboards/not-a-uuid/tiles/t1/run', {}],
    ]
    const failures: string[] = []
    for (const [label, method, path, data] of cases) {
      const res = await apiRequest(request, method, path, { token, data })
      const text = await res.text()
      expect(text, `${label}: error body must not leak SQL`).not.toMatch(SQL_LEAK)
      // A cursor that does not fit its sort column is ignored (offset paging, SEC-05 as built),
      // so tampered cursors may answer 200; every other malformed input must answer 4xx.
      const tolerant = label.includes('cursor') && res.status() === 200
      if (res.status() >= 500 || (res.status() < 400 && !tolerant)) failures.push(`${label}: ${res.status()}`)
    }
    expect(failures, 'malformed input must answer 4xx').toEqual([])
  })

  // SEC-06
  test('contains on an encrypted field filters even for short terms', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const run = async (value: string) => {
      const res = await apiRequest(request, 'POST', '/api/reports/preview', {
        token,
        data: {
          datasetId: 'customers.entities',
          limit: 100,
          definition: { type: 'flat_list', fields: ['id', 'primary_email'], filters: [{ kind: 'literal', field: 'primary_email', op: 'contains', value }], sort: [] },
        },
      })
      expect([200, 400]).toContain(res.status())
      return res.status() === 200 ? ((await res.json()) as { rows: Array<{ primary_email: string | null }> }).rows : null
    }
    for (const term of ['@', 'ab']) {
      const rows = await run(term)
      if (rows === null) continue // refusing the filter (400) is an acceptable contract
      const notMatching = rows.filter((row) => !(row.primary_email ?? '').toLowerCase().includes(term))
      expect(notMatching.length, `contains '${term}' returned rows whose email does not contain it`).toBe(0)
    }
  })
})
