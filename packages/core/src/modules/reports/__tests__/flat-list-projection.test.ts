/**
 * SEC-08: a QueryEngine response enricher can add keys the dataset never declares
 * (staff time entries carried `description`, `tags`, `isLocked`). Flat-list rows must
 * hold the selected fields only, so field ACL governs everything a report returns.
 */
import { executeFlatList } from '../lib/execute'
import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine, QueryResult } from '@open-mercato/shared/lib/query/types'

const dataset: Dataset = defineDataset({
  id: 'staff.time_entries',
  moduleId: 'staff',
  labelKey: 'staff.reports.datasets.time_entries.label',
  entityType: 'staff:staff_time_entry',
  fields: [
    { key: 'id', labelKey: 'staff.fields.id', kind: 'id' },
    { key: 'duration_minutes', labelKey: 'staff.fields.duration', kind: 'integer' },
    { key: 'date', labelKey: 'staff.fields.date', kind: 'date' },
    { key: 'cf:priority', labelKey: 'staff.fields.priority', kind: 'custom_field', customField: { entityId: 'staff:staff_time_entry', key: 'priority', valueKind: 'text' } },
  ],
  defaultSort: [{ field: 'date', dir: 'desc' }],
})

function engineReturning(items: Record<string, unknown>[]): QueryEngine {
  return {
    async query(_entity, opts) {
      return { items, page: 1, pageSize: opts?.page?.pageSize ?? 100, total: items.length } as QueryResult
    },
  }
}

describe('flat-list row projection', () => {
  const run = (definition: ReportDefinition, items: Record<string, unknown>[]) =>
    executeFlatList(engineReturning(items), {
      dataset,
      definition,
      userFeatures: new Set(['staff.timesheets.view']),
      tenantId: 't1',
      organizationId: 'o1',
    })

  it('drops enricher keys the definition did not select', async () => {
    const out = await run(
      { type: 'flat_list', fields: ['id', 'duration_minutes'], filters: [], sort: [{ field: 'date', dir: 'desc' }] },
      [{ id: 'e1', duration_minutes: 30, date: '2026-01-01', description: 'secret', tags: ['x'], isLocked: true, lockedReportId: 'r1' }],
    )
    expect(out.rows).toEqual([{ id: 'e1', duration_minutes: 30 }])
  })

  it('keeps custom field values, returned under their sanitized alias', async () => {
    const out = await run(
      { type: 'flat_list', fields: ['id', 'cf:priority'], filters: [], sort: [] },
      [{ id: 'e1', cf_priority: 'high', roundedMinutes: 30 }],
    )
    expect(out.rows).toEqual([{ id: 'e1', cf_priority: 'high' }])
  })
})

describe('money columns carry their currency', () => {
  const orders: Dataset = defineDataset({
    id: 'sales.orders',
    moduleId: 'sales',
    labelKey: 'sales.reports.datasets.orders.label',
    entityType: 'sales:sales_order',
    fields: [
      { key: 'id', labelKey: 'sales.fields.id', kind: 'id' },
      { key: 'currency_code', labelKey: 'sales.fields.currency_code', kind: 'enum' },
      { key: 'total', labelKey: 'sales.fields.total', kind: 'money', currencyField: 'currency_code' },
      { key: 'cost', labelKey: 'sales.fields.cost', kind: 'money', currencyField: 'cost_currency' },
      { key: 'cost_currency', labelKey: 'sales.fields.cost_currency', kind: 'enum' },
    ],
    fieldAcl: { cost_currency: ['sales.costs.view'] },
  })
  const calls: Array<{ fields?: string[] }> = []
  const engine: QueryEngine = {
    async query(_entity, opts) {
      calls.push({ fields: opts?.fields as string[] | undefined })
      return { items: [{ id: 'o1', total: '10.00', currency_code: 'EUR', cost: '4.00', cost_currency: 'USD', secret: 'x' }], page: 1, pageSize: 100, total: 1 } as QueryResult
    },
  }
  const definition: ReportDefinition = { type: 'flat_list', fields: ['id', 'total', 'cost'], filters: [], sort: [] }

  it('fetches and returns the currency field of a selected money column', async () => {
    calls.length = 0
    const out = await executeFlatList(engine, { dataset: orders, definition, userFeatures: new Set(['sales.costs.view']), tenantId: 't1', organizationId: 'o1' })
    expect(calls[0].fields).toEqual(expect.arrayContaining(['currency_code', 'cost_currency']))
    expect(out.rows).toEqual([{ id: 'o1', total: '10.00', currency_code: 'EUR', cost: '4.00', cost_currency: 'USD' }])
  })

  it('leaves out a currency field the viewer may not read', async () => {
    calls.length = 0
    const restricted: Dataset = { ...orders, fieldAcl: { cost_currency: ['sales.costs.view'] } }
    const out = await executeFlatList(engine, { dataset: restricted, definition, userFeatures: new Set([]), tenantId: 't1', organizationId: 'o1' })
    expect(out.rows).toEqual([{ id: 'o1', total: '10.00', currency_code: 'EUR', cost: '4.00' }])
    expect(calls[0].fields).not.toContain('cost_currency')
  })
})
