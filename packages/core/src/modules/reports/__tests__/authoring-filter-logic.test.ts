import type { FilterExpr } from '@open-mercato/shared/modules/reports/dsl'
import { applyFilterLogic, FilterLogicError, hasOrGroup, parseFilterLogic } from '../lib/filter-logic'
import { bindFiltersToParameters } from '../lib/parameters'
import { splitFilterExprs, translateFilterTree } from '../lib/query-translator'

const f = (field: string, value: unknown = 1): FilterExpr => ({ kind: 'literal', field, op: 'eq', value })

function reasonOf(run: () => unknown): string | null {
  try {
    run()
    return null
  } catch (err) {
    if (err instanceof FilterLogicError) return err.reason
    throw err
  }
}

describe('parseFilterLogic', () => {
  test('AND binds tighter than OR', () => {
    expect(parseFilterLogic('1 OR 2 AND 3', 3)).toEqual({
      kind: 'or',
      children: [{ kind: 'ref', index: 0 }, { kind: 'and', children: [{ kind: 'ref', index: 1 }, { kind: 'ref', index: 2 }] }],
    })
  })

  test('parentheses override precedence; keywords are case-insensitive', () => {
    expect(parseFilterLogic('(1 or 2) and 3', 3)).toEqual({
      kind: 'and',
      children: [{ kind: 'or', children: [{ kind: 'ref', index: 0 }, { kind: 'ref', index: 1 }] }, { kind: 'ref', index: 2 }],
    })
  })

  test('NOT applies to the next operand', () => {
    expect(parseFilterLogic('1 AND NOT 2', 2)).toEqual({
      kind: 'and',
      children: [{ kind: 'ref', index: 0 }, { kind: 'not', child: { kind: 'ref', index: 1 } }],
    })
  })

  test.each([
    ['', 'empty'],
    ['1 AND', 'unexpected_end'],
    ['1 2', 'unexpected_token'],
    ['1 XOR 2', 'unexpected_token'],
    ['(1 OR 2', 'unexpected_end'],
    ['1 OR 2)', 'unexpected_token'],
    ['3', 'unknown_filter'],
    ['0', 'unknown_filter'],
    ['1; DROP TABLE x', 'unexpected_token'],
  ])('rejects %p (%s)', (logic, reason) => {
    expect(reasonOf(() => parseFilterLogic(logic, 2))).toBe(reason)
  })

  test('requireAll rejects unused filters (save-time rule)', () => {
    expect(reasonOf(() => parseFilterLogic('1 OR 2', 3, { requireAll: true }))).toBe('unused_filter')
    expect(reasonOf(() => parseFilterLogic('1 OR 2', 3))).toBeNull()
  })

  test('nesting deeper than 5 levels is rejected', () => {
    expect(reasonOf(() => parseFilterLogic('(((((1)))))', 1))).toBeNull()
    expect(reasonOf(() => parseFilterLogic('((((((1))))))', 1))).toBe('too_deep')
  })

  test('more than 20 filters are rejected', () => {
    expect(reasonOf(() => parseFilterLogic('1', 21))).toBe('too_many_filters')
  })

  test('errors carry the position of the offending token', () => {
    try {
      parseFilterLogic('1 AND 9', 2)
    } catch (err) {
      expect(err).toBeInstanceOf(FilterLogicError)
      expect((err as FilterLogicError).position).toBe(6)
      expect((err as FilterLogicError).filterNumber).toBe(9)
    }
  })
})

describe('applyFilterLogic', () => {
  test('builds the group tree and keeps filters the logic does not number (drill / dashboard)', () => {
    const out = applyFilterLogic([f('a'), f('b'), f('c'), f('drill')], '1 AND (2 OR 3)')
    expect(out).toEqual([
      { kind: 'group', op: 'and', children: [f('a'), { kind: 'group', op: 'or', children: [f('b'), f('c')] }] },
      f('drill'),
    ])
  })

  test('NOT is pushed down to an inverted operator (De Morgan)', () => {
    const out = applyFilterLogic([f('a'), { kind: 'literal', field: 'b', op: 'gt', value: 5 }], 'NOT (1 OR 2)')
    expect(out).toEqual([
      {
        kind: 'group',
        op: 'and',
        children: [
          { kind: 'literal', field: 'a', op: 'ne', value: 1 },
          { kind: 'literal', field: 'b', op: 'lte', value: 5 },
        ],
      },
    ])
  })

  test('NOT over a non-invertible filter fails clearly', () => {
    expect(() => applyFilterLogic([{ kind: 'literal', field: 'a', op: 'contains', value: 'x' }], 'NOT 1')).toThrow(FilterLogicError)
  })

  test('no logic leaves the filters untouched', () => {
    expect(applyFilterLogic([f('a'), f('b')], undefined)).toEqual([f('a'), f('b')])
    expect(applyFilterLogic([f('a')], '   ')).toEqual([f('a')])
  })

  test('hasOrGroup detects nested OR groups only', () => {
    expect(hasOrGroup([f('a'), { kind: 'group', op: 'and', children: [f('b')] }])).toBe(false)
    expect(hasOrGroup([{ kind: 'group', op: 'and', children: [{ kind: 'group', op: 'or', children: [f('b'), f('c')] }] }])).toBe(true)
  })
})

describe('binding + translation of filter trees', () => {
  test('OR with an unset parameter leaves the whole OR unconstrained; AND siblings stay', () => {
    const filters = applyFilterLogic(
      [f('a'), { kind: 'parameter', field: 'b', op: 'eq', parameter: 'missing' }, f('c')],
      '1 AND (2 OR 3)',
    )
    expect(bindFiltersToParameters(filters, new Map())).toEqual([f('a')])
  })

  test('split sends AND leaves to the engine and OR groups to the condition tree', () => {
    const tree: FilterExpr = { kind: 'group', op: 'or', children: [f('b'), { kind: 'literal', field: 'c', op: 'between', value: { from: 1, to: 5 } }] }
    const { flat, trees } = splitFilterExprs([{ kind: 'group', op: 'and', children: [f('a'), tree] }])
    expect(flat).toEqual([f('a')])
    expect(trees).toEqual([tree])
    expect(translateFilterTree(tree)).toEqual({
      kind: 'or',
      children: [
        { kind: 'filter', filter: { field: 'b', op: 'eq', value: 1 } },
        {
          kind: 'and',
          children: [
            { kind: 'filter', filter: { field: 'c', op: 'gte', value: 1 } },
            { kind: 'filter', filter: { field: 'c', op: 'lte', value: 5 } },
          ],
        },
      ],
    })
  })
})
