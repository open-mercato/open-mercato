import { test, expect, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-015: exports (spec 4, `.ai/specs/2026-12-02-reports-exports-and-pdf.md`).
 *
 *  1. Small sync CSV: UTF-8 BOM, formula-injection guard on text, numeric strings such as `-12.50`
 *     stay unprefixed, RFC 4180 quoting, dates as ISO 8601.
 *  2. Background CSV export (`mode: 'async'`) reaches `completed` and downloads with the requester.
 *  3. Background export of a flat list that needs the SQL engine (row formula) completes.
 *  4. The download route re-checks ownership: another user gets 404.
 *  5. Contract: unsupported format 400, dashboard export accepts only `pdf`.
 */
type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; permission?: string }
type ExecutionStatus = { id: string; status: string; error?: string | null; downloadUrl?: string | null }

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'skipped'])

async function waitForExecution(request: APIRequestContext, token: string, id: string, timeoutMs = 45_000): Promise<ExecutionStatus> {
  const started = Date.now()
  for (;;) {
    const response = await apiRequest(request, 'GET', `/api/reports/executions/${id}`, { token })
    expect(response.ok(), 'execution status should be readable by its requester').toBe(true)
    const body = (await response.json()) as ExecutionStatus
    if (TERMINAL.has(body.status) || Date.now() - started > timeoutMs) return body
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

test.describe('TC-REPORTS-015: exports', () => {
  test('sync CSV format, background exports, download ACL', async ({ request }) => {
    test.setTimeout(180_000)
    const token = await getAuthToken(request)
    const employeeToken = await getAuthToken(request, 'employee')
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    const myRoot = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)
    expect(myRoot, 'expected the admin My Reports folder').toBeTruthy()

    const suffix = Date.now().toString(36)
    const dealIds: string[] = []
    const reportIds: string[] = []
    let dashboardId: string | null = null
    const createReport = async (name: string, type: string, datasetId: string, definition: Record<string, unknown>) => {
      const response = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: { folderId: myRoot!.id, name: `qa-deliv TC015 ${name} ${suffix}`, type, datasetId, definition },
      })
      expect(response.status(), `${name} report create`).toBe(201)
      const id = ((await response.json()) as { id: string }).id
      reportIds.push(id)
      return id
    }

    try {
      for (const [title, valueAmount] of [['=1+1 tc015', 12.5], ['-12.50', 3], ['tc015 "quoted, comma"', 7]] as const) {
        const deal = await apiRequest(request, 'POST', '/api/customers/deals', { token, data: { title, valueAmount, valueCurrency: 'USD' } })
        expect(deal.status()).toBe(201)
        dealIds.push(((await deal.json()) as { id: string }).id)
      }
      const flatDeals = await createReport('deals', 'flat_list', 'customers.deals', {
        type: 'flat_list',
        fields: ['title', 'value_amount', 'value_currency', 'created_at'],
        filters: [{ kind: 'literal', field: 'id', op: 'in', value: dealIds }],
        sort: [{ field: 'value_amount', dir: 'asc' }],
      })

      // 1. Small sync CSV.
      const sync = await apiRequest(request, 'POST', `/api/reports/reports/${flatDeals}/export`, { token, data: { format: 'csv' } })
      expect(sync.status()).toBe(200)
      expect(sync.headers()['x-om-report-mode']).toBe('sync')
      const csv = (await sync.body()).toString('utf8')
      expect(csv.charCodeAt(0), 'CSV starts with a UTF-8 BOM').toBe(0xfeff)
      expect(csv).toContain("'=1+1 tc015")
      expect(csv).toMatch(/\n-12\.50,3,USD,/)
      expect(csv).toContain('"tc015 ""quoted, comma"""')
      expect(csv, 'created_at should be ISO 8601').toMatch(/,\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/)

      // 5. Contract.
      const badFormat = await apiRequest(request, 'POST', `/api/reports/reports/${flatDeals}/export`, { token, data: { format: 'docx' } })
      expect(badFormat.status()).toBe(400)

      // 2. Background CSV export completes and downloads.
      const people = await createReport('people', 'flat_list', 'customers.entities', {
        type: 'flat_list',
        fields: ['id', 'display_name', 'kind'],
        filters: [],
        sort: [{ field: 'kind', dir: 'asc' }],
      })
      const asyncExport = await apiRequest(request, 'POST', `/api/reports/reports/${people}/export`, { token, data: { format: 'csv', mode: 'async' } })
      expect(asyncExport.status()).toBe(202)
      const { executionId } = (await asyncExport.json()) as { executionId: string }
      const done = await waitForExecution(request, token, executionId)
      expect(done.status, `background export should complete (error: ${done.error ?? 'none'})`).toBe('completed')
      const download = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token })
      if (done.status === 'completed') {
        expect(download.status()).toBe(200)
        expect((await download.body()).toString('utf8').charCodeAt(0)).toBe(0xfeff)
      } else {
        expect(download.status(), 'an unfinished export is not downloadable').toBe(409)
      }

      // 4. Another user cannot download the requester's file.
      const foreign = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token: employeeToken })
      expect(foreign.status()).toBe(404)

      // 3. Flat list through the SQL engine (row formula) in the background.
      const withFormula = await createReport('formula', 'flat_list', 'customers.deals', {
        type: 'flat_list',
        fields: ['title', 'value_amount', 'neg'],
        filters: [{ kind: 'literal', field: 'id', op: 'in', value: dealIds }],
        sort: [],
        formulas: [{ alias: 'neg', label: 'Negated', expr: '0 - value_amount', kind: 'money' }],
      })
      const formulaExport = await apiRequest(request, 'POST', `/api/reports/reports/${withFormula}/export`, { token, data: { format: 'csv', mode: 'async' } })
      expect(formulaExport.status()).toBe(202)
      const formulaDone = await waitForExecution(request, token, ((await formulaExport.json()) as { executionId: string }).executionId)
      expect(formulaDone.status, `formula flat-list export should complete (error: ${formulaDone.error ?? 'none'})`).toBe('completed')

      const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
        token,
        data: { folderId: myRoot!.id, name: `qa-deliv TC015 dash ${suffix}`, layout: { tiles: [{ id: 't1', kind: 'report', reportId: people, x: 0, y: 0, w: 12, h: 4 }] } },
      })
      expect(dashboard.status()).toBe(201)
      dashboardId = ((await dashboard.json()) as { id: string }).id
      const dashCsv = await apiRequest(request, 'POST', `/api/reports/dashboards/${dashboardId}/export`, { token, data: { format: 'csv' } })
      expect(dashCsv.status()).toBe(400)
    } finally {
      await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
      for (const id of reportIds.reverse()) await deleteEntityByBody(request, token, '/api/reports/reports', id)
      for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id)
    }
  })
})
