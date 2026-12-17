/**
 * QA 2026-12-08 (TC-REPORTS-036, -037): exports, the PDF, the email preview and the result view
 * headed measures by their alias ("Sum Value Amount") and printed the grand-total row with an
 * empty group cell. One header rule and one rollup label now serve all of them.
 */
import type { Dataset, ReportColumnDescriptor } from '@open-mercato/shared/modules/reports/dsl'
import { describeMeasure } from '../lib/columns'
import { columnHeaderLabel, rollupCellLabel } from '../lib/format'
import { planExportColumns } from '../lib/export'

const dataset = {
  id: 'customers.deals',
  fields: [
    { key: 'status', labelKey: 'customers.deals.status', kind: 'enum' },
    { key: 'value_amount', labelKey: 'customers.deals.value', kind: 'money', currencyField: 'value_currency' },
    { key: 'id', labelKey: 'customers.deals.id', kind: 'id' },
  ],
} as unknown as Dataset

const labels: Record<string, string> = {
  'customers.deals.status': 'Status',
  'customers.deals.value': 'Value',
  'customers.deals.id': 'Deal ID',
  'reports.detail.aggregation.sum': 'SUM',
  'reports.detail.aggregation.count': 'COUNT',
  'reports.authoring.result.grandTotal': 'Grand total',
  'reports.authoring.result.subtotal': 'Subtotal',
}
const translate = (key: string, fallback: string) => labels[key] ?? fallback

describe('column headers', () => {
  it('heads a measure without an alias by aggregation and field label', () => {
    const sum = describeMeasure(dataset, { field: 'value_amount', aggregation: 'sum' })
    const count = describeMeasure(dataset, { field: 'id', aggregation: 'count' })
    expect(sum.sourceLabelKey).toBe('customers.deals.value')
    expect(columnHeaderLabel(sum.key, sum, translate)).toBe('SUM · Value')
    expect(columnHeaderLabel(count.key, count, translate)).toBe('COUNT · Deal ID')
  })

  it('keeps an author alias and other labels', () => {
    const aliased = describeMeasure(dataset, { field: 'id', aggregation: 'count', alias: 'deals' })
    expect(aliased.sourceLabelKey).toBeUndefined()
    expect(columnHeaderLabel(aliased.key, aliased, translate)).toBe('Deals')
    expect(columnHeaderLabel('status', { key: 'status', labelKey: 'customers.deals.status', kind: 'enum' }, translate)).toBe('Status')
    expect(columnHeaderLabel('margin', { key: 'margin', label: 'Margin %', kind: 'float' }, translate)).toBe('Margin %')
    expect(columnHeaderLabel('created_at', undefined, translate)).toBe('Created At')
  })
})

describe('rollup row labels', () => {
  const keys = ['status', 'owner']
  it('labels the empty group cell of a grand total and a subtotal row', () => {
    expect(rollupCellLabel({ status: null, owner: null, _level: -1 }, keys, 'status', translate)).toBe('Grand total')
    expect(rollupCellLabel({ status: null, owner: null, _level: -1 }, keys, 'owner', translate)).toBeNull()
    expect(rollupCellLabel({ status: 'open', owner: null, _level: 1 }, keys, 'owner', translate)).toBe('Subtotal')
    expect(rollupCellLabel({ status: 'open', owner: null, _level: 1 }, keys, 'status', translate)).toBeNull()
    expect(rollupCellLabel({ status: 'open', owner: 'ann', _level: 0 }, keys, 'status', translate)).toBeNull()
    expect(rollupCellLabel({ status: 'open' }, keys, 'status', translate)).toBeNull()
  })

  it('export plans use the headers and label the total row', () => {
    const descriptors: ReportColumnDescriptor[] = [
      { key: 'status', labelKey: 'customers.deals.status', kind: 'enum' },
      describeMeasure(dataset, { field: 'id', aggregation: 'count' }),
    ]
    const plan = planExportColumns(
      [{ field: 'status', header: 'status' }, { field: 'count_id', header: 'count_id' }],
      descriptors,
      translate,
      { groupKeys: ['status'] },
    )
    expect(plan.columns.map((column) => column.header)).toEqual(['Status', 'COUNT · Deal ID'])
    expect(plan.mapRow({ status: null, count_id: 4, _level: -1 })).toMatchObject({ status: 'Grand total', count_id: 4 })
    expect(plan.mapRow({ status: 'open', count_id: 2, _level: 0 })).toMatchObject({ status: 'open' })
  })
})
