// packages/ui/src/backend/filters/__tests__/filterValidation.test.ts
import { validateTreeForApply, type ValidationError } from '../filterValidation'
import type { AdvancedFilterTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import type { FilterFieldDef } from '@open-mercato/shared/lib/query/advanced-filter'

const fields: FilterFieldDef[] = [
  { key: 'name', label: 'Name', type: 'text' },
  { key: 'created_at', label: 'Created', type: 'date' },
  { key: 'amount', label: 'Amount', type: 'number' },
  { key: 'tags', label: 'Tags', type: 'tags' },
  { key: 'status', label: 'Status', type: 'select' },
]

function tree(...children: any[]): AdvancedFilterTree {
  return { root: { id: 'r', type: 'group', combinator: 'and', children } }
}

describe('validateTreeForApply', () => {
  it('returns ok for empty tree', () => {
    expect(validateTreeForApply(tree(), fields)).toEqual({ ok: true })
  })

  it('flags rule with empty value on value-required op', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'name', operator: 'contains', value: '' })
    const r = validateTreeForApply(t, fields)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors[0].ruleId).toBe('a')
  })

  it('passes valueless operator without value', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'name', operator: 'is_empty', value: undefined })
    expect(validateTreeForApply(t, fields)).toEqual({ ok: true })
  })

  it('flags multi-value op with empty array', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'tags', operator: 'has_any_of', value: [] })
    const r = validateTreeForApply(t, fields)
    expect(r.ok).toBe(false)
  })

  it('flags tags multi-value op holding only blank entries', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'tags', operator: 'has_all_of', value: ['', '  '] })
    const r = validateTreeForApply(t, fields)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors[0].messageKey).toBe('ui.advancedFilter.error.missingValue')
  })

  it('flags tags multi-value op holding a plain string instead of an array', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'tags', operator: 'has_none_of', value: 'vip' })
    expect(validateTreeForApply(t, fields).ok).toBe(false)
  })

  it.each(['has_any_of', 'has_all_of', 'has_none_of'] as const)('accepts %s on a tags field with an array value', (operator) => {
    const t = tree({ id: 'a', type: 'rule', field: 'tags', operator, value: ['vip', 'eu'] })
    expect(validateTreeForApply(t, fields)).toEqual({ ok: true })
  })

  it('flags between op with one endpoint missing', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'created_at', operator: 'between', value: ['2026-01-01', ''] })
    const r = validateTreeForApply(t, fields)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors[0].messageKey).toBe('ui.advancedFilter.error.betweenIncomplete')
  })

  it('flags reversed date between range when end day is before start day', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'created_at', operator: 'between', value: ['2026-10-13', '2026-10-11'] })
    const r = validateTreeForApply(t, fields)
    expect(r).toEqual({
      ok: false,
      errors: [
        {
          ruleId: 'a',
          messageKey: 'ui.advancedFilter.error.betweenReversed',
          message: 'End date must be on or after start date',
        },
      ],
    })
  })

  it('accepts inclusive same-day and ascending date between ranges', () => {
    const sameDay = tree({ id: 'a', type: 'rule', field: 'created_at', operator: 'between', value: ['2026-10-13', '2026-10-13'] })
    const ascending = tree({ id: 'b', type: 'rule', field: 'created_at', operator: 'between', value: ['2026-10-11', '2026-10-13'] })
    expect(validateTreeForApply(sameDay, fields)).toEqual({ ok: true })
    expect(validateTreeForApply(ascending, fields)).toEqual({ ok: true })
  })

  it('flags reversed ISO datetime ranges on date fields and accepts ascending timestamps', () => {
    const reversed = tree({
      id: 'a',
      type: 'rule',
      field: 'created_at',
      operator: 'between',
      value: ['2026-10-13T00:00:00.000Z', '2026-10-11T23:59:59.999Z'],
    })
    const valid = tree({
      id: 'b',
      type: 'rule',
      field: 'created_at',
      operator: 'between',
      value: ['2026-10-13T00:00:00.000Z', '2026-10-13T23:59:59.999Z'],
    })
    expect(validateTreeForApply(reversed, fields).ok).toBe(false)
    expect(validateTreeForApply(valid, fields)).toEqual({ ok: true })
  })

  it('flags reversed YYYY-MM-DD between ranges even before field definitions hydrate', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'created_at', operator: 'between', value: ['2026-10-13', '2026-10-11'] })
    const r = validateTreeForApply(t, [])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors[0].messageKey).toBe('ui.advancedFilter.error.betweenReversed')
  })

  it('preserves full calendar years 0001-0099 when validating date between ranges', () => {
    const reversed = tree({ id: 'a', type: 'rule', field: 'created_at', operator: 'between', value: ['0050-10-13', '0050-10-11'] })
    const reversedYear1 = tree({ id: 'b', type: 'rule', field: 'created_at', operator: 'between', value: ['0001-01-02', '0001-01-01'] })
    const sameDay = tree({ id: 'c', type: 'rule', field: 'created_at', operator: 'between', value: ['0004-02-29', '0004-02-29'] })
    const ascending = tree({ id: 'd', type: 'rule', field: 'created_at', operator: 'between', value: ['0001-01-01', '0099-12-31'] })

    expect(validateTreeForApply(reversed, fields)).toEqual({
      ok: false,
      errors: [
        {
          ruleId: 'a',
          messageKey: 'ui.advancedFilter.error.betweenReversed',
          message: 'End date must be on or after start date',
        },
      ],
    })
    expect(validateTreeForApply(reversedYear1, fields).ok).toBe(false)
    expect(validateTreeForApply(sameDay, fields)).toEqual({ ok: true })
    expect(validateTreeForApply(ascending, fields)).toEqual({ ok: true })
  })

  it('does not flag numeric between ranges as date errors', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'amount', operator: 'between', value: ['100', '200'] })
    expect(validateTreeForApply(t, fields)).toEqual({ ok: true })
  })

  it('flags reversed date between ranges nested inside sub-groups', () => {
    const t = tree({
      id: 'g1',
      type: 'group',
      combinator: 'or',
      children: [
        { id: 'nested', type: 'rule', field: 'created_at', operator: 'between', value: ['2026-10-13', '2026-10-11'] },
      ],
    })
    const r = validateTreeForApply(t, fields)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.map((e) => [e.ruleId, e.messageKey])).toEqual([['nested', 'ui.advancedFilter.error.betweenReversed']])
  })

  it('walks nested groups and reports errors from sub-groups', () => {
    const t = tree(
      { id: 'a', type: 'rule', field: 'name', operator: 'contains', value: 'okay' },
      { id: 'g1', type: 'group', combinator: 'or', children: [
        { id: 'b', type: 'rule', field: 'name', operator: 'contains', value: '' },
      ] },
    )
    const r = validateTreeForApply(t, fields)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.map(e => e.ruleId)).toEqual(['b'])
  })

  it('allows non-blank one-character substring text operators', () => {
    const t = tree({ id: 'a', type: 'rule', field: 'name', operator: 'contains', value: 'a' })
    expect(validateTreeForApply(t, fields)).toEqual({ ok: true })
  })

  it('allows all non-blank substring operators regardless of length', () => {
    for (const op of ['contains', 'does_not_contain', 'starts_with', 'ends_with'] as const) {
      const short = tree({ id: 'a', type: 'rule', field: 'name', operator: op, value: 'ab' })
      expect(validateTreeForApply(short, fields)).toEqual({ ok: true })
    }
  })
})
