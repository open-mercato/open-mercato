import { test, expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import {
  createCompanyFixture,
  createDealFixture,
  deleteEntityByBody,
  deleteEntityIfExists,
} from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-007: authoring parity (spec 7 — `.ai/specs/2026-12-02-reports-authoring-parity.md`).
 *
 *  1. Cross filter: "companies without deals" over two fixture companies returns only the one with no deal.
 *  2. Filter logic: `1 AND (2 OR 3)` saves and runs; an invalid logic string is rejected with 400.
 *  3. Row formula column + sort, relative-date filter and conditional formats save and run.
 *  4. Grouped report with subtotal flags and a summary formula returns the formula alias.
 *  5. `POST /formulas/validate` answers ok / error with a position.
 */
type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; permission?: string }
type RunBody = { rows?: Array<Record<string, unknown>>; columns?: Array<{ key: string }> }

test.describe('TC-REPORTS-007: authoring parity', () => {
  test('cross filters, filter logic, formulas, summary formulas and formula validation', async ({ request }) => {
    const token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    expect(folders.ok()).toBe(true)
    const folderItems = ((await folders.json()) as { items: FolderItem[] }).items
    const myRoot = folderItems.find((f) => f.kind === 'private' && f.ownedByViewer) ?? folderItems.find((f) => f.permission === 'edit')
    expect(myRoot, 'expected an editable folder (My Reports root)').toBeTruthy()

    const suffix = Date.now().toString(36)
    let withDealId: string | null = null
    let withoutDealId: string | null = null
    let dealId: string | null = null
    const reportIds: string[] = []

    const createReport = async (name: string, type: string, definition: Record<string, unknown>) => {
      const response = await apiRequest(request, 'POST', '/api/reports/reports', {
        token,
        data: { folderId: myRoot!.id, name: `TC007 ${name} ${suffix}`, type, datasetId: 'customers.entities', definition },
      })
      return response
    }
    const run = async (reportId: string) => {
      const response = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/run`, { token, data: { mode: 'sync', tier: 'run' } })
      expect(response.ok(), `report ${reportId} should run`).toBe(true)
      return (await response.json()) as RunBody
    }

    try {
      withDealId = await createCompanyFixture(request, token, `TC007 with deal ${suffix}`)
      withoutDealId = await createCompanyFixture(request, token, `TC007 without deal ${suffix}`)
      dealId = await createDealFixture(request, token, { title: `TC007 deal ${suffix}`, companyIds: [withDealId], valueAmount: 100, valueCurrency: 'USD' })

      const idFilter = { kind: 'literal', field: 'id', op: 'in', value: [withDealId, withoutDealId] }

      // 1. Companies without deals.
      const without = await createReport('without deals', 'flat_list', {
        type: 'flat_list',
        fields: ['id', 'display_name'],
        filters: [idFilter],
        sort: [],
        crossFilters: [{ relation: 'company_deals', with: false }],
      })
      expect(without.status(), 'cross-filter report create should return 201').toBe(201)
      const withoutId = ((await without.json()) as { id: string }).id
      reportIds.push(withoutId)
      const withoutRows = (await run(withoutId)).rows ?? []
      expect(withoutRows.map((row) => row.id)).toEqual([withoutDealId])

      // 2. Filter logic.
      const logic = await createReport('logic', 'flat_list', {
        type: 'flat_list',
        fields: ['id'],
        filters: [
          idFilter,
          { kind: 'literal', field: 'kind', op: 'eq', value: 'company' },
          { kind: 'literal', field: 'kind', op: 'eq', value: 'person' },
        ],
        filterLogic: '1 AND (2 OR 3)',
        sort: [],
      })
      expect(logic.status()).toBe(201)
      const logicId = ((await logic.json()) as { id: string }).id
      reportIds.push(logicId)
      const logicRows = (await run(logicId)).rows ?? []
      expect(logicRows.map((row) => row.id).sort()).toEqual([withDealId, withoutDealId].sort())

      const badLogic = await createReport('bad logic', 'flat_list', {
        type: 'flat_list',
        fields: ['id'],
        filters: [idFilter],
        filterLogic: '1 OR 2',
        sort: [],
      })
      expect(badLogic.status(), 'logic referencing a missing filter is rejected').toBe(400)

      // 3. Formula column + sort, relative date filter, conditional formats.
      const formula = await createReport('formula', 'flat_list', {
        type: 'flat_list',
        fields: ['id', 'age_days'],
        filters: [idFilter, { kind: 'relative_date', field: 'created_at', op: 'within', anchor: 'today', offset: -1, unit: 'day' }],
        sort: [{ field: 'age_days', dir: 'desc' }],
        formulas: [{ alias: 'age_days', label: 'Age (days)', expr: 'DATE_DIFF(day, created_at, TODAY())', kind: 'number' }],
        conditionalFormats: [{ column: 'age_days', rules: [{ op: 'lte', value: 1, tone: 'success' }] }],
      })
      expect(formula.status(), 'formula report create should return 201').toBe(201)
      const formulaId = ((await formula.json()) as { id: string }).id
      reportIds.push(formulaId)
      const formulaRows = (await run(formulaId)).rows ?? []
      expect(formulaRows).toHaveLength(2)
      for (const row of formulaRows) expect(Number(row.age_days)).toBeLessThanOrEqual(1)

      // 4. Grouped + summary formula + subtotal flags.
      const grouped = await createReport('grouped', 'grouped', {
        type: 'grouped',
        fields: [],
        groupBy: ['kind'],
        measures: [{ field: 'id', aggregation: 'count', alias: 'entities' }],
        filters: [idFilter],
        sort: [],
        showGrandTotal: true,
        summaryFormulas: [{ alias: 'double', expr: 'entities * 2', kind: 'number' }],
      })
      expect(grouped.status(), 'grouped report create should return 201').toBe(201)
      const groupedId = ((await grouped.json()) as { id: string }).id
      reportIds.push(groupedId)
      const groupedRows = (await run(groupedId)).rows ?? []
      const companyRow = groupedRows.find((row) => row.kind === 'company' && row._level !== -1)
      expect(companyRow, 'company group present').toBeTruthy()
      expect(Number(companyRow!.double)).toBe(Number(companyRow!.entities) * 2)

      // 5. Formula validation endpoint.
      const ok = await apiRequest(request, 'POST', '/api/reports/formulas/validate', {
        token,
        data: { datasetId: 'customers.entities', expr: 'DATE_DIFF(day, created_at, TODAY())', kind: 'number', scope: 'row' },
      })
      expect(ok.ok()).toBe(true)
      expect(await ok.json()).toMatchObject({ ok: true, type: 'number' })
      const bad = await apiRequest(request, 'POST', '/api/reports/formulas/validate', {
        token,
        data: { datasetId: 'customers.entities', expr: 'created_at + ', scope: 'row' },
      })
      expect(bad.ok()).toBe(true)
      expect(await bad.json()).toMatchObject({ ok: false, error: { reason: 'syntax' } })
    } finally {
      for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
      await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', withDealId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', withoutDealId)
    }
  })
})
