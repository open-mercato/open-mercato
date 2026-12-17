import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { assertKnownFieldRefs } from '../lib/field-redact'
import { AuthoringError } from '../lib/authoring'
import { classifyRunError } from '../lib/run-errors'

const people = {
  id: 'customers.entities',
  moduleId: 'customers',
  labelKey: 'x',
  entityType: 'customers:customer_entity',
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'display_name', labelKey: 'x', kind: 'text' },
    { key: 'kind', labelKey: 'x', kind: 'enum' },
  ],
} as unknown as Dataset

const orders = {
  id: 'sales.orders',
  moduleId: 'sales',
  labelKey: 'x',
  entityType: 'sales:sales_order',
  joins: [{ id: 'customer', dataset: 'customers.entities', on: { local: 'customer_entity_id', remote: 'id' }, cardinality: 'many-to-one' }],
  fields: [
    { key: 'id', labelKey: 'x', kind: 'id' },
    { key: 'status', labelKey: 'x', kind: 'enum' },
    { key: 'grand_total', labelKey: 'x', kind: 'money' },
  ],
} as unknown as Dataset

const flat = (patch: Partial<Extract<ReportDefinition, { type: 'flat_list' }>>): ReportDefinition =>
  ({ type: 'flat_list', fields: ['id'], filters: [], sort: [], ...patch }) as ReportDefinition

function reasonOf(fn: () => void): string | null {
  try {
    fn()
    return null
  } catch (err) {
    return err instanceof AuthoringError ? err.reason : 'other'
  }
}

describe('SEC-03: filters and sorts only reach declared dataset fields', () => {
  test('a filter on an undeclared column is unknown_field', () => {
    const definition = flat({ filters: [{ kind: 'literal', field: 'description', op: 'is_not_null' }] })
    expect(reasonOf(() => assertKnownFieldRefs(definition, people))).toBe('unknown_field')
  })

  test('an aggregate filter on organization_id is unknown_field', () => {
    const definition = {
      type: 'grouped',
      fields: ['kind'],
      groupBy: ['kind'],
      measures: [{ field: 'id', aggregation: 'count' }],
      filters: [{ kind: 'group', op: 'or', children: [{ kind: 'literal', field: 'organization_id', op: 'is_not_null' }] }],
      sort: [],
    } as unknown as ReportDefinition
    expect(reasonOf(() => assertKnownFieldRefs(definition, people))).toBe('unknown_field')
  })

  test('a sort on an undeclared column and an unknown output field are unknown_field', () => {
    expect(reasonOf(() => assertKnownFieldRefs(flat({ sort: [{ field: 'temperature', dir: 'asc' }] }), people))).toBe('unknown_field')
    expect(reasonOf(() => assertKnownFieldRefs(flat({ fields: ['id', 'nope'] }), people))).toBe('unknown_field')
  })

  test('declared fields, joined fields, measure aliases and computed columns pass', () => {
    const grouped = {
      type: 'grouped',
      fields: [],
      groupBy: ['status'],
      measures: [{ field: 'grand_total', aggregation: 'sum' }],
      filters: [{ kind: 'literal', field: 'customer.kind', op: 'eq', value: 'company' }],
      sort: [{ field: 'sum_grand_total', dir: 'desc' }],
    } as unknown as ReportDefinition
    expect(reasonOf(() => assertKnownFieldRefs(grouped, orders, { 'customers.entities': people }))).toBeNull()
    expect(reasonOf(() => assertKnownFieldRefs(flat({ fields: ['id', 'customer.description'] }), orders, { 'customers.entities': people }))).toBe('unknown_field')
    const withFormula = flat({ fields: ['id', 'double'], formulas: [{ alias: 'double', expr: 'grand_total * 2', kind: 'money' }] } as never)
    expect(reasonOf(() => assertKnownFieldRefs(withFormula, orders))).toBeNull()
  })

  test('an unknown field answers 400 definition_invalid, not 500', () => {
    let error: unknown
    try {
      assertKnownFieldRefs(flat({ fields: ['nope'] }), people)
    } catch (err) {
      error = err
    }
    expect(classifyRunError(error)?.error.code).toBe('definition_invalid')
  })
})
