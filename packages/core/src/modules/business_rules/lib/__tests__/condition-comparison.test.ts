import { evaluateExpression, MAX_EXPRESSION_NODES, type SimpleCondition } from '../expression-evaluator'

test.each([
  [undefined, '<', 100, false],
  [null, '<=', 100, false],
  [true, '=', 1, false],
  [[], '=', 0, false],
  ['true', '=', true, true],
  ['100.00', '=', '100', true],
  ['123456789012345.1234', '=', '123456789012345.1235', false],
  [new Date('2026-01-01'), '<', '2026-01-02', true],
])('compares %p %s %p without lossy coercion', (actual, operator, value, expected) => {
  expect(evaluateExpression({ field: 'item', operator, value } as SimpleCondition, { item: actual }, {})).toBe(expected)
})

test('applies a single evaluation budget to the whole condition tree', () => {
  const rule = { field: 'item', operator: '=', value: 1 } as SimpleCondition
  const group = { operator: 'AND' as const, rules: Array(25).fill(rule) }
  expect(() => evaluateExpression({
    operator: 'AND', rules: Array(Math.ceil(MAX_EXPRESSION_NODES / 25)).fill(group),
  }, { item: 1 }, {})).toThrow('node limit')
})
