import {
  findTriggerOperandProblem,
  formatTriggerOperand,
  parseTriggerOperand,
  retargetTriggerOperand,
} from '../trigger-operand'

describe('parseTriggerOperand', () => {
  it.each([
    ['gt', '5', 5],
    ['lte', ' -2.5 ', -2.5],
    ['gte', 'abc', 'abc'],
    ['gt', '', ''],
    ['eq', 'true', true],
    ['eq', '5', 5],
    ['eq', '005', '005'],
    ['eq', '"5"', '5'],
    ['neq', 'paid', 'paid'],
    ['in', '["a", 2]', ['a', 2]],
    ['in', 'paid, shipped', ['paid', 'shipped']],
    ['notIn', '1, 2,', [1, 2]],
    ['in', '[a, b]', '[a, b]'],
    ['in', '  ', '  '],
    ['gt', '0x10', '0x10'],
    ['gt', '1e3', 1000],
    ['startsWith', '2024', '2024'],
    ['contains', 'true', 'true'],
    ['regex', '^\\d+$', '^\\d+$'],
  ])('%s %j -> %j', (operator, text, expected) => {
    expect(parseTriggerOperand(operator, text)).toEqual(expected)
  })
})

describe('formatTriggerOperand', () => {
  it.each([
    ['eq', '5'],
    ['eq', 'paid'],
    ['eq', '"quoted"'],
    ['eq', ' 5'],
    ['eq', true],
    ['eq', null],
    ['gt', 5],
    ['in', ['a', 2]],
    ['notIn', ['1', 'x']],
    ['startsWith', '2024'],
  ])('%s %j survives a format/parse round trip', (operator, value) => {
    expect(parseTriggerOperand(operator, formatTriggerOperand(operator, value))).toEqual(value)
  })

  it('shows a stored numeric-looking string quoted so text equality is kept', () => {
    expect(formatTriggerOperand('eq', '5')).toBe('"5"')
    expect(formatTriggerOperand('eq', '005')).toBe('005')
    expect(formatTriggerOperand('eq', undefined)).toBe('')
  })
})

describe('retargetTriggerOperand', () => {
  it('converts the stored operand for the new operator without carrying display quotes over', () => {
    expect(retargetTriggerOperand('contains', '005')).toBe('005')
    expect(retargetTriggerOperand('startsWith', '5')).toBe('5')
    expect(retargetTriggerOperand('gt', '5')).toBe(5)
    expect(retargetTriggerOperand('in', 'paid, shipped')).toEqual(['paid', 'shipped'])
    expect(retargetTriggerOperand('eq', 5)).toBe(5)
  })
})

describe('findTriggerOperandProblem', () => {
  it('flags operands the operator can never match and ignores blank ones', () => {
    expect(findTriggerOperandProblem('gt', '5')).toBe('number')
    expect(findTriggerOperandProblem('in', 'paid')).toBe('list')
    expect(findTriggerOperandProblem('gt', 5)).toBeNull()
    expect(findTriggerOperandProblem('in', ['paid'])).toBeNull()
    expect(findTriggerOperandProblem('gt', '')).toBeNull()
    expect(findTriggerOperandProblem('in', '  ')).toBeNull()
    expect(findTriggerOperandProblem('eq', '5')).toBe('text')
    expect(findTriggerOperandProblem('eq', '005')).toBeNull()
    expect(findTriggerOperandProblem('startsWith', '5')).toBeNull()
  })
})
