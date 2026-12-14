/**
 * Grouped Details run (spec 2026-12-11 P2.4 / P2.5): detail rows of the
 * innermost returned groups, base fields hydrated through the QueryEngine by
 * id (row-level RBAC applies), restricted Details fields hidden rather than
 * failing the run, and the legacy `hideDetails` key read as `subtotalsOnly`.
 */
import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { runGroupDetail } from '../lib/sql/aggregate'
import { loadDataset } from '../lib/datasets-registry'
import { readDetailRowsMax, redactDetailFieldsForRun, runGroupDetails, type GroupDetailsArgs } from '../lib/group-details'
import { hiddenDetailFields, redactHiddenDetailFields, withoutDetailFields } from '../lib/field-redact'
import { migrateLegacyDefinitionKeys, subtotalsOnlyOf } from '../lib/definition-migrate'
import { reportDefinitionSchema } from '../data/validators'

jest.mock('../lib/sql/aggregate', () => ({
  ...jest.requireActual('../lib/sql/aggregate'),
  runGroupDetail: jest.fn(),
}))
jest.mock('../lib/datasets-registry', () => ({
  ...jest.requireActual('../lib/datasets-registry'),
  loadDataset: jest.fn(),
}))

const runGroupDetailMock = runGroupDetail as jest.MockedFunction<typeof runGroupDetail>
const loadDatasetMock = loadDataset as jest.MockedFunction<typeof loadDataset>

const deals: Dataset = defineDataset({
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'x',
  entityType: 'customers:customer_deal',
  joins: [{ id: 'company', dataset: 'customers.companies', on: { local: 'company_id', remote: 'id' } }],
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'status', labelKey: 'x', kind: 'enum', groupable: true },
    { key: 'title', labelKey: 'x', kind: 'text' },
    { key: 'value_amount', labelKey: 'x', kind: 'float' },
    { key: 'margin', labelKey: 'x', kind: 'float' },
    { key: 'company_id', labelKey: 'x', kind: 'fk' },
  ],
  fieldAcl: { margin: ['customers.view_margin'] },
})

const companies: Dataset = defineDataset({
  id: 'customers.companies',
  moduleId: 'customers',
  labelKey: 'x',
  entityType: 'customers:customer_company',
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'name', labelKey: 'x', kind: 'text' },
    { key: 'tax_id', labelKey: 'x', kind: 'text' },
  ],
  fieldAcl: { tax_id: ['customers.view_pii'] },
})

function grouped(overrides: Partial<Extract<ReportDefinition, { type: 'grouped' }>> = {}): Extract<ReportDefinition, { type: 'grouped' }> {
  return {
    type: 'grouped',
    fields: ['title'],
    groupBy: ['status'],
    measures: [{ field: 'value_amount', aggregation: 'sum' }],
    filters: [],
    sort: [],
    ...overrides,
  }
}

function args(overrides: Partial<GroupDetailsArgs> = {}): GroupDetailsArgs {
  return {
    dataset: deals,
    definition: grouped(),
    joinedDatasets: {},
    filters: [],
    crossFilters: [],
    dimensions: [{ field: 'status', alias: 'status' }],
    groupRows: [
      { status: 'open', sum_value_amount: 30, _level: 0 },
      { status: 'won', sum_value_amount: 70, _level: 0 },
      { status: null, sum_value_amount: 100, _level: -1 },
      { status: 'Other', sum_value_amount: 5, _other: true },
    ],
    maxRows: 2000,
    hiddenFields: [],
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    userFeatures: new Set(['customers.*']),
    timezone: 'UTC',
    timeoutMs: 1000,
    deps: {} as GroupDetailsArgs['deps'],
    ...overrides,
  }
}

function queryEngine(items: Record<string, unknown>[]): { engine: QueryEngine; query: jest.Mock } {
  const query = jest.fn(async () => ({ items, total: items.length, page: 1, pageSize: items.length }))
  return { engine: { query } as unknown as QueryEngine, query }
}

beforeEach(() => {
  runGroupDetailMock.mockReset()
  loadDatasetMock.mockReset()
})

describe('runGroupDetails', () => {
  test('reads Details of innermost groups only and hydrates base fields by id under row-level RBAC', async () => {
    runGroupDetailMock.mockResolvedValue({
      rows: [
        { id: 'd1', group: 0, values: {} },
        { id: 'd2', group: 0, values: {} },
        { id: 'd3', group: 1, values: {} },
      ],
      truncated: true,
    })
    // Row-level RBAC hid d2 from the QueryEngine read.
    const { engine, query } = queryEngine([{ id: 'd1', title: 'Deal A' }, { id: 'd3', title: 'Deal C' }])
    const details = await runGroupDetails(engine, args())
    const request = runGroupDetailMock.mock.calls[0][1]
    expect(request.tuples).toEqual([['open'], ['won']])
    expect(request.tenantId).toBe('tenant-1')
    expect(request.organizationId).toBe('org-1')
    expect(request.columns).toEqual([])
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0][1]).toMatchObject({
      filters: [{ field: 'id', op: 'in', value: ['d1', 'd2', 'd3'] }],
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      extensions: { userId: 'user-1' },
    })
    expect(details.rows).toEqual([
      { _group: 0, id: 'd1', title: 'Deal A' },
      { _group: 1, id: 'd3', title: 'Deal C' },
    ])
    expect(details.truncated).toBe(true)
    expect(details.fields).toEqual(['title'])
  })

  test('no innermost groups or no Details fields: no query at all', async () => {
    const { engine, query } = queryEngine([])
    const onlyTotals = await runGroupDetails(engine, args({ groupRows: [{ status: null, _level: -1 }, { status: 'Other', _other: true }] }))
    expect(onlyTotals.rows).toEqual([])
    const noFields = await runGroupDetails(engine, args({ definition: grouped({ fields: [] }) }))
    expect(noFields.rows).toEqual([])
    expect(runGroupDetailMock).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })

  test('the detail row cap defaults to 2000 and reads OM_REPORTS_DETAIL_ROWS_MAX', () => {
    const previous = process.env.OM_REPORTS_DETAIL_ROWS_MAX
    delete process.env.OM_REPORTS_DETAIL_ROWS_MAX
    expect(readDetailRowsMax()).toBe(2000)
    process.env.OM_REPORTS_DETAIL_ROWS_MAX = '150'
    expect(readDetailRowsMax()).toBe(150)
    process.env.OM_REPORTS_DETAIL_ROWS_MAX = 'nope'
    expect(readDetailRowsMax()).toBe(2000)
    if (previous === undefined) delete process.env.OM_REPORTS_DETAIL_ROWS_MAX
    else process.env.OM_REPORTS_DETAIL_ROWS_MAX = previous
  })
})

describe('field ACL of Details fields', () => {
  const viewer = new Set(['customers.view'])

  test('a restricted Details field is hidden, not refused; the aggregate keeps running', () => {
    const definition = grouped({ fields: ['title', 'margin'] })
    expect(hiddenDetailFields(definition, deals, viewer)).toEqual(['margin'])
    expect(hiddenDetailFields(definition, deals, new Set(['customers.view_margin']))).toEqual([])
    const redacted = redactHiddenDetailFields(definition, deals, viewer)
    expect(redacted.type === 'grouped' && redacted.fields).toEqual(['title'])
  })

  test('a row formula over a restricted field is hidden and dropped unless used elsewhere', () => {
    const definition = grouped({
      fields: ['title', 'margin_pct'],
      formulas: [
        { alias: 'margin_pct', expr: 'margin / value_amount', kind: 'number' },
        { alias: 'double_value', expr: 'value_amount * 2', kind: 'number' },
      ],
    })
    expect(hiddenDetailFields(definition, deals, viewer)).toEqual(['margin_pct'])
    const dropped = withoutDetailFields(definition, ['margin_pct'])
    expect(dropped.type === 'grouped' && dropped.formulas?.map((formula) => formula.alias)).toEqual(['double_value'])
    const sorted = withoutDetailFields({ ...definition, sort: [{ field: 'margin_pct', dir: 'desc' }] }, ['margin_pct'])
    expect(sorted.type === 'grouped' && sorted.formulas?.map((formula) => formula.alias)).toEqual(['margin_pct', 'double_value'])
  })

  test('join fields are checked against the joined dataset the user may see', async () => {
    loadDatasetMock.mockResolvedValue(companies)
    const definition = grouped({ fields: ['title', 'company.name', 'company.tax_id'] })
    const redacted = await redactDetailFieldsForRun(definition, deals, viewer)
    expect(redacted.hidden).toEqual(['company.tax_id'])
    expect(redacted.definition.type === 'grouped' && redacted.definition.fields).toEqual(['title', 'company.name'])
    loadDatasetMock.mockResolvedValue(null)
    const invisible = await redactDetailFieldsForRun(definition, deals, viewer)
    expect(invisible.hidden).toEqual(['company.name', 'company.tax_id'])
  })
})

describe('subtotalsOnly (formerly hideDetails)', () => {
  test('the legacy key is read as subtotalsOnly; an explicit subtotalsOnly wins', () => {
    expect(migrateLegacyDefinitionKeys({ type: 'grouped', hideDetails: true })).toEqual({ type: 'grouped', subtotalsOnly: true })
    expect(migrateLegacyDefinitionKeys({ type: 'grouped', hideDetails: true, subtotalsOnly: false })).toEqual({ type: 'grouped', subtotalsOnly: false })
    expect(subtotalsOnlyOf({ type: 'grouped', hideDetails: true })).toBe(true)
    expect(subtotalsOnlyOf({ type: 'grouped' })).toBe(false)
  })

  test('stored definitions with hideDetails still validate', () => {
    const parsed = reportDefinitionSchema.parse({ ...grouped(), showSubtotals: true, hideDetails: true })
    expect(parsed).toMatchObject({ type: 'grouped', subtotalsOnly: true })
    expect('hideDetails' in parsed).toBe(false)
  })
})
