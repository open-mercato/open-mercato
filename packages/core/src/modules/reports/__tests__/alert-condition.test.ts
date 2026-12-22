import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import {
  alertChannels,
  alertMeasuresOf,
  evaluateAlertCondition,
  readAlertState,
  totalOf,
  validateAlertCondition,
  valueMatches,
  TOTAL_KEY,
} from '../lib/alert-condition'
import { alertConditionSchema, scheduleCreateSchema, type AlertCondition } from '../data/validators'

const grouped: ReportDefinition = {
  type: 'grouped',
  fields: ['stage', 'value'],
  groupBy: ['stage'],
  measures: [
    { field: 'value', aggregation: 'sum', alias: 'pipeline' },
    { field: 'value', aggregation: 'avg', alias: 'avg_deal' },
  ],
  filters: [],
  sort: [],
}

const SUM = { alias: 'pipeline', aggregation: 'sum' }
const ROWS = [
  { stage: 'open', pipeline: 120 },
  { stage: 'won', pipeline: 30 },
]

function condition(overrides: Partial<AlertCondition> = {}): AlertCondition {
  return { measure: 'pipeline', op: '>', value: 100, ...overrides }
}

describe('alert condition schema', () => {
  test('accepts a valid condition and rejects bad ones', () => {
    expect(alertConditionSchema.safeParse(condition({ channels: ['email'] })).success).toBe(true)
    expect(alertConditionSchema.safeParse(condition({ op: 'changed_by_pct', value: -5 })).success).toBe(false)
    expect(alertConditionSchema.safeParse(condition({ channels: ['email', 'email'] })).success).toBe(false)
    expect(alertConditionSchema.safeParse({ ...condition(), op: 'between' }).success).toBe(false)
  })

  test('schedules accept an optional, nullable condition', () => {
    const base = {
      reportId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      name: 'Alert',
      cadence: 'daily@09:00',
      timezone: 'UTC',
      recipients: [{ type: 'email', email: 'a@example.com' }],
    }
    expect(scheduleCreateSchema.safeParse({ ...base, condition: condition() }).success).toBe(true)
    expect(scheduleCreateSchema.safeParse({ ...base, condition: null }).success).toBe(true)
  })
})

describe('measures and save-time validation', () => {
  test('lists measure aliases of aggregated reports only', () => {
    expect(alertMeasuresOf(grouped).map((measure) => measure.alias)).toEqual(['pipeline', 'avg_deal'])
    expect(alertMeasuresOf({ type: 'flat_list', fields: ['id'], filters: [], sort: [] })).toEqual([])
  })

  test('flags unsupported reports and unknown measures', () => {
    expect(validateAlertCondition(condition(), grouped)).toBeNull()
    expect(validateAlertCondition(condition({ measure: 'nope' }), grouped)).toBe('unknown_measure')
    expect(validateAlertCondition(condition(), { type: 'flat_list', fields: ['id'], filters: [], sort: [] })).toBe('report_not_aggregated')
  })

  test('defaults to both channels', () => {
    expect(alertChannels(null)).toEqual(['email', 'in_app'])
    expect(alertChannels({ channels: ['in_app'] })).toEqual(['in_app'])
  })
})

describe('value matching', () => {
  test('fixed thresholds', () => {
    expect(valueMatches(condition(), 101, undefined)).toBe(true)
    expect(valueMatches(condition(), 100, undefined)).toBe(false)
    expect(valueMatches(condition({ op: '<=' }), 100, undefined)).toBe(true)
    expect(valueMatches(condition({ op: '=' }), 100, undefined)).toBe(true)
    expect(valueMatches(condition(), null, undefined)).toBe(false)
  })

  test('previous run comparison needs a previous value', () => {
    const vsPrevious = condition({ compareTo: 'previous_run' })
    expect(valueMatches(vsPrevious, 120, undefined)).toBe(false)
    expect(valueMatches(vsPrevious, 120, 100)).toBe(true)
    expect(valueMatches(vsPrevious, 90, 100)).toBe(false)
  })

  test('changed_by_pct compares the absolute change', () => {
    const pct = condition({ op: 'changed_by_pct', value: 20 })
    expect(valueMatches(pct, 79, 100)).toBe(true)
    expect(valueMatches(pct, 110, 100)).toBe(false)
    expect(valueMatches(pct, 5, 0)).toBe(true)
    expect(valueMatches(pct, 5, undefined)).toBe(false)
  })
})

describe('totals', () => {
  test('prefers the grand total row, then a single row, then additive combination', () => {
    expect(totalOf([...ROWS, { stage: null, pipeline: 999, _level: -1 }], SUM)).toBe(999)
    expect(totalOf([{ pipeline: 42 }], SUM)).toBe(42)
    expect(totalOf(ROWS, SUM)).toBe(150)
    expect(totalOf(ROWS, { alias: 'pipeline', aggregation: 'max' })).toBe(120)
    expect(totalOf(ROWS, { alias: 'pipeline', aggregation: 'avg' })).toBeNull()
    expect(totalOf([], SUM)).toBe(0)
  })
})

describe('evaluateAlertCondition', () => {
  const now = new Date('2026-12-01T09:00:00Z')

  test('total scope stores the observed total', () => {
    const out = evaluateAlertCondition({ condition: condition(), measure: SUM, rows: ROWS, groupKeys: ['stage'], now })
    expect(out).toMatchObject({ met: true, triggered: true, suppressed: false, observed: 150, matchedGroups: 1 })
    expect(out.state).toEqual({ values: { [TOTAL_KEY]: 150 }, met: true, at: now.toISOString() })
  })

  test('any_group and all_groups', () => {
    const any = evaluateAlertCondition({ condition: condition({ scope: 'any_group' }), measure: SUM, rows: ROWS, groupKeys: ['stage'], now })
    expect(any).toMatchObject({ met: true, matchedGroups: 1, observed: 120 })
    const all = evaluateAlertCondition({ condition: condition({ scope: 'all_groups' }), measure: SUM, rows: ROWS, groupKeys: ['stage'], now })
    expect(all.met).toBe(false)
    const subtotalsIgnored = evaluateAlertCondition({
      condition: condition({ scope: 'all_groups', value: 10 }),
      measure: SUM,
      rows: [...ROWS, { stage: null, pipeline: 1, _level: -1 }],
      groupKeys: ['stage'],
      now,
    })
    expect(subtotalsIgnored.met).toBe(true)
  })

  test('group scope compares each group with its own previous value', () => {
    const first = evaluateAlertCondition({ condition: condition({ scope: 'any_group', compareTo: 'previous_run' }), measure: SUM, rows: ROWS, groupKeys: ['stage'], now })
    expect(first.met).toBe(false)
    const second = evaluateAlertCondition({
      condition: condition({ scope: 'any_group', compareTo: 'previous_run' }),
      measure: SUM,
      rows: [{ stage: 'open', pipeline: 110 }, { stage: 'won', pipeline: 31 }],
      groupKeys: ['stage'],
      previous: first.state,
      now,
    })
    expect(second).toMatchObject({ met: true, matchedGroups: 1, observed: 31 })
  })

  test('notify-once suppresses while the condition keeps holding, re-arms after it clears', () => {
    const once = condition({ notifyOnce: true })
    const first = evaluateAlertCondition({ condition: once, measure: SUM, rows: ROWS, groupKeys: [], now })
    expect(first.triggered).toBe(true)
    const second = evaluateAlertCondition({ condition: once, measure: SUM, rows: ROWS, groupKeys: [], previous: first.state, now })
    expect(second).toMatchObject({ met: true, triggered: false, suppressed: true })
    const cleared = evaluateAlertCondition({ condition: once, measure: SUM, rows: [{ pipeline: 1 }], groupKeys: [], previous: second.state, now })
    expect(cleared.met).toBe(false)
    const again = evaluateAlertCondition({ condition: once, measure: SUM, rows: ROWS, groupKeys: [], previous: cleared.state, now })
    expect(again.triggered).toBe(true)
  })

  test('readAlertState tolerates junk', () => {
    expect(readAlertState(null)).toEqual({})
    expect(readAlertState([1])).toEqual({})
    expect(readAlertState({ owner: { values: { __total: 3 }, met: true, at: 'x' }, bad: 4 })).toEqual({
      owner: { values: { __total: 3 }, met: true, at: 'x' },
    })
  })
})
