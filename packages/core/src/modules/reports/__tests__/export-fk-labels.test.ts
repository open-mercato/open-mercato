/**
 * Exports read by people show an fk column as the record's label, like the
 * report UI (`meta.fkLabels`); JSON keeps the ids for systems that import it.
 */
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { ExecutionResult } from '../lib/execute'
import { exportShowsFkLabels, planExportColumns, serializeReportResult } from '../lib/export'

const CUSTOMER = '6cd9bf0b-5504-4188-826c-e941d7f3a9d1'
const UNKNOWN = 'd4257c1e-0557-4373-8536-7b4d991f5005'
const descriptors = [
  { key: 'order_number', label: 'Order', kind: 'text' },
  { key: 'customer_entity_id', label: 'Customer', kind: 'fk' },
] as unknown as NonNullable<ExecutionResult['meta']['columns']>
const definition: ReportDefinition = { type: 'flat_list', fields: ['order_number', 'customer_entity_id'], filters: [], sort: [] }
const result: ExecutionResult = {
  mode: 'sync',
  rows: [
    { order_number: 'SO-1', customer_entity_id: CUSTOMER },
    { order_number: 'SO-2', customer_entity_id: UNKNOWN },
    { order_number: 'SO-3', customer_entity_id: null },
  ],
  total: 3,
  meta: { duration_ms: 0, truncated: false, cap: 100, columns: descriptors, fkLabels: { [CUSTOMER]: 'Copperleaf Design Co.' } },
}

describe('fk labels in exports', () => {
  test('CSV shows the label, keeps an unresolved id and an empty value', () => {
    const csv = serializeReportResult(definition, result, 'csv').body.toString()
    const lines = csv.replace(/^﻿/, '').split('\n')
    expect(lines.slice(1)).toEqual(['SO-1,Copperleaf Design Co.', `SO-2,${UNKNOWN}`, 'SO-3,'])
  })

  test('JSON keeps the ids', () => {
    const json = JSON.parse(serializeReportResult(definition, result, 'json').body.toString())
    const rows = Array.isArray(json) ? json : json.rows ?? json.items
    expect(JSON.stringify(rows)).toContain(CUSTOMER)
    expect(JSON.stringify(rows)).not.toContain('Copperleaf')
  })

  test('the column plan maps fk values only when labels are passed', () => {
    const plan = planExportColumns([{ field: 'order_number', header: 'Order' }, { field: 'customer_entity_id', header: 'Customer' }], descriptors)
    expect(plan.mapRow(result.rows[0])).toEqual(result.rows[0])
    expect(plan.mapRow(result.rows[0], result.meta.fkLabels)).toEqual({ order_number: 'SO-1', customer_entity_id: 'Copperleaf Design Co.' })
  })

  test('only JSON is a machine format', () => {
    expect(['csv', 'xlsx', 'xml', 'markdown'].every(exportShowsFkLabels)).toBe(true)
    expect(exportShowsFkLabels('json')).toBe(false)
  })
})
