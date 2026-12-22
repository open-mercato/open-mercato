import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import {
  assertAuthoringValid,
  AuthoringError,
  defaultMeasureAggregation,
  measureAggregationOptions,
  measureFieldGroup,
} from '../lib/authoring'
import { partitionMeasureFields } from '../backend/reports/[id]/components/builder-helpers'

const fields = [
  { key: 'id', kind: 'id' },
  { key: 'title', kind: 'text', aggregations: ['count', 'count_distinct'] as const },
  { key: 'status', kind: 'enum' },
  { key: 'owner_user_id', kind: 'fk' },
  { key: 'value_amount', kind: 'money', aggregations: ['sum', 'avg', 'min', 'max', 'count'] as const },
  { key: 'probability', kind: 'integer', aggregations: ['avg', 'min', 'max'] as const },
  { key: 'weight', kind: 'float' },
  { key: 'expected_close_at', kind: 'datetime', aggregations: ['min', 'max', 'count'] as const },
  { key: 'created_on', kind: 'date' },
  { key: 'is_active', kind: 'boolean' },
  { key: 'size_bucket', kind: 'text' },
].map((field) => ({ ...field, aggregations: field.aggregations ? [...field.aggregations] : undefined }))

describe('measure picker groups', () => {
  it('partitions fields into numbers, dates and count only, keeping their order', () => {
    const groups = partitionMeasureFields(fields)
    expect(groups.numbers.map((field) => field.key)).toEqual(['value_amount', 'probability', 'weight'])
    expect(groups.dates.map((field) => field.key)).toEqual(['expected_close_at', 'created_on'])
    expect(groups.count_only.map((field) => field.key)).toEqual(['id', 'title', 'status', 'owner_user_id', 'is_active', 'size_bucket'])
  })

  it('offers every allowed aggregation for numbers and min / max for dates', () => {
    expect(measureAggregationOptions('money')).toEqual(['count', 'count_distinct', 'sum', 'avg', 'min', 'max'])
    expect(measureAggregationOptions('integer', ['avg', 'min', 'max'])).toEqual(['count', 'avg', 'min', 'max'])
    expect(measureAggregationOptions('datetime')).toEqual(['count', 'count_distinct', 'min', 'max'])
    expect(measureAggregationOptions('datetime', ['min', 'max', 'count'])).toEqual(['count', 'min', 'max'])
  })

  it('offers count and count distinct only for other fields', () => {
    expect(measureAggregationOptions('enum')).toEqual(['count', 'count_distinct'])
    expect(measureAggregationOptions('text')).toEqual(['count', 'count_distinct'])
    expect(measureAggregationOptions('fk')).toEqual(['count', 'count_distinct'])
    expect(measureFieldGroup('custom_field')).toBe('count_only')
    expect(measureFieldGroup('custom_field', ['sum', 'avg'])).toBe('numbers')
  })

  it('picks sum for numbers, max for dates and count distinct (count for id) for the rest', () => {
    expect(defaultMeasureAggregation('money')).toBe('sum')
    expect(defaultMeasureAggregation('integer', ['avg', 'min', 'max'])).toBe('avg')
    expect(defaultMeasureAggregation('datetime')).toBe('max')
    expect(defaultMeasureAggregation('enum')).toBe('count_distinct')
    expect(defaultMeasureAggregation('id', undefined, 'id')).toBe('count')
    expect(defaultMeasureAggregation('text', ['count'])).toBe('count')
  })
})

describe('measure aggregation validation', () => {
  const dataset = {
    id: 'customers.deals',
    entityType: 'customers:customer_deal',
    labelKey: 'x',
    fields: [
      { key: 'status', labelKey: 'x', kind: 'enum' },
      { key: 'expected_close_at', labelKey: 'x', kind: 'datetime' },
      { key: 'value_amount', labelKey: 'x', kind: 'money' },
    ],
  } as unknown as Dataset
  const grouped = (measures: Array<{ field: string; aggregation: 'sum' | 'avg' | 'max' | 'count_distinct' }>) =>
    ({ type: 'grouped', fields: [], groupBy: ['status'], measures, filters: [], sort: [] }) as unknown as ReportDefinition

  it('rejects sum / avg on a non-numeric field', () => {
    expect(() => assertAuthoringValid(grouped([{ field: 'status', aggregation: 'sum' }]), dataset)).toThrow(AuthoringError)
    expect(() => assertAuthoringValid(grouped([{ field: 'expected_close_at', aggregation: 'avg' }]), dataset)).toThrow(AuthoringError)
  })

  it('accepts the aggregations the picker offers', () => {
    expect(() => assertAuthoringValid(grouped([
      { field: 'value_amount', aggregation: 'sum' },
      { field: 'expected_close_at', aggregation: 'max' },
      { field: 'status', aggregation: 'count_distinct' },
    ]), dataset)).not.toThrow()
  })
})
