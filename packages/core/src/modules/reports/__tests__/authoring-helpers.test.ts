import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import {
  applyRollupVisibility,
  applySummaryFormulas,
  assertAuthoringValid,
  AuthoringError,
  computedFieldPaths,
  describeRef,
  effectiveRollup,
  expandFieldRef,
  flatListNeedsSql,
  recordsDefinition,
} from '../lib/authoring'
import { cellTone, conditionalFormatMap, ruleMatches } from '../lib/conditional-format'
import { collectReferencedFieldPaths } from '../lib/field-redact'
import { buildXlsx } from '../lib/xlsx'
import { readZip } from './support/zip'

const dataset = {
  id: 'sales.orders',
  entityId: 'sales:sales_order',
  labelKey: 'x',
  fields: [
    { key: 'id', kind: 'uuid' },
    { key: 'order_number', kind: 'text' },
    { key: 'status', kind: 'text' },
    { key: 'grand_total', kind: 'money' },
    { key: 'discount_total', kind: 'money' },
    { key: 'placed_at', kind: 'datetime' },
    { key: 'notes', kind: 'text', encrypted: true },
    { key: 'meta', kind: 'json' },
  ],
  joins: [{ id: 'customer', dataset: 'customers.entities', on: { local: 'customer_entity_id', remote: 'id' }, cardinality: 'many-to-one' }],
  relations: [{ id: 'lines', dataset: 'sales.order_lines', on: { local: 'id', remote: 'order_id' } }],
} as unknown as Dataset

type Grouped = Extract<ReportDefinition, { type: 'grouped' }>
type Flat = Extract<ReportDefinition, { type: 'flat_list' }>

const grouped = (extra: Partial<Grouped> = {}): Grouped => ({
  type: 'grouped',
  groupBy: ['status'],
  measures: [{ field: 'grand_total', aggregation: 'sum' }],
  fields: [],
  filters: [],
  sort: [],
  ...extra,
})

const flat = (extra: Partial<Flat> = {}): Flat => ({ type: 'flat_list', fields: ['order_number'], filters: [], sort: [], ...extra })

function reasonOf(run: () => unknown): string | null {
  try {
    run()
    return null
  } catch (err) {
    if (err instanceof AuthoringError) return err.reason
    throw err
  }
}

describe('computed field references', () => {
  const definition = {
    buckets: [{ alias: 'size', field: 'net', kind: 'ranges' as const, ranges: [{ label: 'S', upTo: 10 }] }],
    formulas: [{ alias: 'net', expr: 'grand_total - discount_total', kind: 'money' as const }],
  }

  test('expandFieldRef follows buckets into formulas into dataset fields', () => {
    expect(expandFieldRef(definition, 'size')).toEqual(['grand_total', 'discount_total'])
    expect(expandFieldRef(definition, 'status')).toEqual(['status'])
    expect(computedFieldPaths(definition).sort()).toEqual(['discount_total', 'grand_total'])
  })

  test('self-referencing formulas do not loop', () => {
    expect(expandFieldRef({ formulas: [{ alias: 'a', expr: 'a + grand_total', kind: 'number' }] }, 'a')).toEqual(['grand_total'])
  })

  test('the field ACL sees the fields behind computed columns', () => {
    const paths = collectReferencedFieldPaths(flat({ fields: ['size'], ...definition }))
    expect(paths).toEqual(expect.arrayContaining(['grand_total', 'discount_total']))
    expect(paths).not.toContain('size')
  })

  test('describeRef labels buckets and formulas', () => {
    expect(describeRef(dataset, 'size', definition)).toEqual({ key: 'size', kind: 'text' })
    expect(describeRef(dataset, 'net', { formulas: [{ alias: 'net', label: 'Net', expr: '1', kind: 'percent' }] })).toEqual({
      key: 'net',
      kind: 'float',
      label: 'Net',
      format: { percent: true },
    })
  })
})

describe('flatListNeedsSql', () => {
  test('plain lists stay on the QueryEngine', () => {
    expect(flatListNeedsSql(flat(), dataset)).toBe(false)
  })

  test.each<[string, Partial<Flat>]>([
    ['filter logic', { filters: [{ kind: 'literal', field: 'status', op: 'eq', value: 'a' }], filterLogic: '1' }],
    ['cross filter', { crossFilters: [{ relation: 'lines', with: false }] as Flat['crossFilters'] }],
    ['joined column', { fields: ['customer.display_name'] }],
    ['formula column', { fields: ['net'], formulas: [{ alias: 'net', expr: 'grand_total', kind: 'money' }] }],
    ['formula sort', { sort: [{ field: 'net', dir: 'desc' }], formulas: [{ alias: 'net', expr: 'grand_total', kind: 'money' }] }],
  ])('%s routes through SQL', (_label, extra) => {
    expect(flatListNeedsSql(flat(extra), dataset)).toBe(true)
  })
})

describe('subtotals and summary formulas', () => {
  const rows = [
    { status: 'a', region: 'x', _level: 0, sum_grand_total: 10 },
    { status: 'a', region: null, _level: 1, sum_grand_total: 10 },
    { status: null, region: null, _level: -1, sum_grand_total: 10 },
  ]

  test('legacy rollup keeps every row', () => {
    expect(applyRollupVisibility(rows, grouped({ rollup: true }))).toHaveLength(3)
    expect(applyRollupVisibility(rows, grouped())).toHaveLength(3)
  })

  test('explicit flags override rollup', () => {
    expect(effectiveRollup(grouped({ rollup: true, showSubtotals: false, showGrandTotal: false }))).toBe(false)
    expect(effectiveRollup(grouped({ showGrandTotal: true }))).toBe(true)
    expect(applyRollupVisibility(rows, grouped({ showGrandTotal: true })).map((row) => row._level)).toEqual([0, -1])
    expect(applyRollupVisibility(rows, grouped({ showSubtotals: true })).map((row) => row._level)).toEqual([0, 1])
  })

  test('subtotalsOnly drops the innermost level only with 2+ group keys', () => {
    expect(applyRollupVisibility(rows, grouped({ groupBy: ['status', 'region'], showSubtotals: true, showGrandTotal: true, subtotalsOnly: true })).map((row) => row._level)).toEqual([1, -1])
    expect(applyRollupVisibility(rows, grouped({ showSubtotals: true, subtotalsOnly: true }))).toHaveLength(2)
  })

  test('summary formulas chain in order and divide safely', () => {
    const out = applySummaryFormulas(
      [{ sum_won: 3, count: 4 }, { sum_won: 1, count: 0 }],
      [
        { alias: 'win_rate', expr: 'sum_won / count', kind: 'percent' },
        { alias: 'pct', expr: 'ROUND(win_rate * 100, 1)', kind: 'number' },
      ],
    )
    expect(out).toEqual([
      { sum_won: 3, count: 4, win_rate: 0.75, pct: 75 },
      { sum_won: 1, count: 0, win_rate: null, pct: null },
    ])
  })
})

describe('recordsDefinition ("Show records")', () => {
  test('keeps filters, logic, cross filters and computed fields; columns = keys + measured fields + top-up', () => {
    const definition = grouped({
      groupBy: ['size'],
      filters: [{ kind: 'literal', field: 'status', op: 'eq', value: 'a' }],
      filterLogic: '1',
      crossFilters: [{ relation: 'lines', with: true }] as Grouped['crossFilters'],
      buckets: [{ alias: 'size', field: 'grand_total', kind: 'ranges', ranges: [{ label: 'S', upTo: 10 }] }],
    })
    const records = recordsDefinition(definition, dataset)
    expect(records.type).toBe('flat_list')
    expect(records.fields).toEqual(['size', 'grand_total', 'id', 'order_number', 'status', 'discount_total'])
    expect(records.filterLogic).toBe('1')
    expect(records.crossFilters).toEqual(definition.crossFilters)
    expect(records.buckets).toEqual(definition.buckets)
    expect(records.fields).not.toContain('meta')
  })

  test('a flat list is its own record list', () => {
    const definition = flat()
    expect(recordsDefinition(definition, dataset)).toBe(definition)
  })
})

describe('assertAuthoringValid', () => {
  test('accepts a consistent definition', () => {
    expect(
      reasonOf(() =>
        assertAuthoringValid(
          grouped({
            buckets: [{ alias: 'size', field: 'grand_total', kind: 'ranges', ranges: [{ label: 'S', upTo: 10 }] }],
            formulas: [{ alias: 'net', expr: 'grand_total - discount_total', kind: 'money' }],
            summaryFormulas: [{ alias: 'half', expr: 'sum_grand_total / 2', kind: 'money' }],
            crossFilters: [{ relation: 'lines', with: true }] as Grouped['crossFilters'],
          }),
          dataset,
        ),
      ),
    ).toBeNull()
  })

  test.each<[string, Partial<Grouped>, string]>([
    ['alias clash', { formulas: [{ alias: 'status', expr: '1', kind: 'number' }] }, 'alias_conflict'],
    ['unknown bucket field', { buckets: [{ alias: 'b', field: 'nope', kind: 'values', groups: [] }] }, 'unknown_field'],
    ['encrypted bucket field', { buckets: [{ alias: 'b', field: 'notes', kind: 'values', groups: [] }] }, 'encrypted_field'],
    ['text range bucket', { buckets: [{ alias: 'b', field: 'status', kind: 'ranges', ranges: [{ label: 'x', upTo: 1 }] }] }, 'type_mismatch'],
    ['formula over encrypted field', { formulas: [{ alias: 'n', expr: 'notes', kind: 'text' }] }, 'not_allowed'],
    ['formula kind mismatch', { formulas: [{ alias: 'n', expr: 'status', kind: 'number' }] }, 'type_mismatch'],
    ['summary formula over unknown alias', { summaryFormulas: [{ alias: 's', expr: 'avg_x * 2', kind: 'number' }] }, 'unknown_identifier'],
    ['unknown relation', { crossFilters: [{ relation: 'nope', with: true }] as Grouped['crossFilters'] }, 'unknown_relation'],
  ])('rejects %s', (_label, extra, reason) => {
    expect(reasonOf(() => assertAuthoringValid(grouped(extra), dataset))).toBe(reason)
  })
})

describe('conditional formats', () => {
  const format = {
    column: 'grand_total',
    rules: [
      { op: 'lt' as const, value: 0, tone: 'error' as const },
      { op: 'between' as const, value: { from: 0, to: 100 }, tone: 'warning' as const },
      { op: 'gt' as const, value: 100, tone: 'success' as const },
    ],
  }

  test('first matching rule wins; numeric strings compare as numbers', () => {
    expect(cellTone(format, -1)).toBe('error')
    expect(cellTone(format, '50.5')).toBe('warning')
    expect(cellTone(format, '1000')).toBe('success')
    expect(cellTone(format, null)).toBeNull()
    expect(cellTone(undefined, 5)).toBeNull()
  })

  test('null rules and text equality', () => {
    expect(ruleMatches({ op: 'is_null', tone: 'neutral' }, null)).toBe(true)
    expect(ruleMatches({ op: 'is_not_null', tone: 'neutral' }, 'x')).toBe(true)
    expect(ruleMatches({ op: 'eq', value: 'won', tone: 'success' }, 'won')).toBe(true)
    expect(ruleMatches({ op: 'ne', value: 'won', tone: 'success' }, 'won')).toBe(false)
  })

  test('the last declaration of a column wins', () => {
    const map = conditionalFormatMap([format, { column: 'grand_total', rules: [] }])
    expect(map.get('grand_total')?.rules).toEqual([])
  })

  test('XLSX cells get a toned style with a solid fill', () => {
    const files = readZip(
      buildXlsx({
        columns: [{ key: 'grand_total', header: 'Total', kind: 'number', conditionalFormat: format }],
        rows: [{ grand_total: -5 }, { grand_total: 50 }],
      }),
    )
    const styles = files['xl/styles.xml']
    expect(styles).toContain('rgb="FFFDE8E8"')
    expect(styles).toContain('rgb="FFA12828"')
    const sheet = files['xl/worksheets/sheet1.xml']
    const styleIds = Array.from(sheet.matchAll(/<c r="A(\d+)"[^>]* s="(\d+)"/g)).map((match) => [match[1], match[2]])
    const byRow = Object.fromEntries(styleIds)
    expect(byRow['2']).toBeDefined()
    expect(byRow['3']).toBeDefined()
    expect(byRow['2']).not.toBe(byRow['3'])
  })
})

describe('metric tiles keep authoring features', () => {
  test('buildSingleMeasureDefinition carries computed fields, cross filters and (unbound) logic', () => {
    const { buildSingleMeasureDefinition } = jest.requireActual('../lib/dashboard-tiles') as typeof import('../lib/dashboard-tiles')
    const definition = grouped({
      filters: [{ kind: 'literal', field: 'status', op: 'eq', value: 'a' }, { kind: 'literal', field: 'status', op: 'eq', value: 'b' }],
      filterLogic: '1 OR 2',
      crossFilters: [{ relation: 'lines', with: true }] as Grouped['crossFilters'],
      formulas: [{ alias: 'net', expr: 'grand_total - discount_total', kind: 'money' }],
      measures: [{ field: 'net', aggregation: 'sum' }],
    })
    const unbound = buildSingleMeasureDefinition(definition, 'sum_net')
    expect(unbound).toMatchObject({ type: 'summary', filterLogic: '1 OR 2', crossFilters: definition.crossFilters, formulas: definition.formulas })
    const bound = buildSingleMeasureDefinition(definition, 'sum_net', [])
    expect(bound.filterLogic).toBeUndefined()
    expect(bound.formulas).toEqual(definition.formulas)
  })
})

describe('builder chart reconcile keeps summary-formula series', () => {
  test('a summary alias survives as a Y series; single-series charts keep one', () => {
    const { reconcileChartDefinition } = jest.requireActual('../lib/definition-migrate') as typeof import('../lib/definition-migrate')
    const chart = {
      type: 'chart' as const,
      chart: { type: 'bar' as const, xField: 'status', yFields: ['sum_grand_total', 'double'] },
      groupBy: ['status'],
      measures: [{ field: 'grand_total', aggregation: 'sum' as const }],
      filters: [],
      summaryFormulas: [{ alias: 'double', expr: 'sum_grand_total * 2', kind: 'number' }],
    }
    expect(reconcileChartDefinition(chart, chart)).toBe(chart)
    const changed = { ...chart, measures: [{ field: 'grand_total', aggregation: 'avg' as const }] }
    expect(reconcileChartDefinition(chart, changed).type === 'chart' && (reconcileChartDefinition(chart, changed) as typeof chart).chart.yFields).toEqual(['avg_grand_total', 'double'])
    const pie = { ...chart, chart: { ...chart.chart, type: 'pie' as const, yFields: ['double'] } }
    expect((reconcileChartDefinition(pie, pie) as typeof chart).chart.yFields).toEqual(['double'])
  })
})
