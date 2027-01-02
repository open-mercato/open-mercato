import type { ComparisonOperator, LogicalOperator } from '../data/validators'
import { testLinearRegex } from '@open-mercato/shared/lib/regex/linear'
import { getNestedValue, resolveSpecialValue } from './value-resolver'
import { createLogger, isLevelEnabled } from '@open-mercato/shared/lib/logger'

const logger = createLogger('business_rules').child({ component: 'expression-evaluator' })

/**
 * Type definitions for condition expressions
 */
export type ConditionExpression = SimpleCondition | GroupCondition

export interface SimpleCondition {
  field: string
  operator: ComparisonOperator
  value: any
  valueField?: string // For field-to-field comparison
}

export interface GroupCondition {
  operator: LogicalOperator // 'AND' | 'OR' | 'NOT'
  rules: ConditionExpression[]
}

export interface EvaluationContext {
  user?: {
    id?: string
    email?: string
    role?: string
    [key: string]: any
  }
  tenant?: {
    id?: string
    [key: string]: any
  }
  organization?: {
    id?: string
    [key: string]: any
  }
  now?: Date
  today?: Date
  [key: string]: any
}

export const MAX_EXPRESSION_DEPTH = 10
export const MAX_EXPRESSION_NODES = 500

type TraversalBudget = {
  nodes: number
}

/**
 * Evaluate a condition expression (simple or grouped)
 */
export function evaluateExpression(
  expression: ConditionExpression,
  data: unknown,
  context: EvaluationContext
): boolean {
  return evaluateExpressionNode(expression, data, context, 0, { nodes: 0 })
}

function evaluateExpressionNode(
  expression: ConditionExpression,
  data: unknown,
  context: EvaluationContext,
  depth: number,
  budget: TraversalBudget,
): boolean {
  if (depth > MAX_EXPRESSION_DEPTH) {
    throw new Error(`Condition expression exceeds maximum nesting depth (${MAX_EXPRESSION_DEPTH})`)
  }
  budget.nodes += 1
  if (budget.nodes > MAX_EXPRESSION_NODES) {
    throw new Error(`Condition expression exceeds maximum node limit (${MAX_EXPRESSION_NODES})`)
  }

  if (isGroupCondition(expression)) {
    return evaluateGroupCondition(expression, data, context, depth, budget)
  }

  return evaluateSimpleCondition(expression, data, context)
}

/**
 * Check if expression is a group condition
 */
function isGroupCondition(expression: ConditionExpression): expression is GroupCondition {
  return 'rules' in expression && Array.isArray(expression.rules)
}

/**
 * Evaluate a simple condition
 */
function evaluateSimpleCondition(
  condition: SimpleCondition,
  data: unknown,
  context: EvaluationContext
): boolean {
  // Left side: always resolve from data (field path)
  const leftValue = resolveFieldPath(condition.field, data)

  let rightValue: unknown
  if (condition.valueField) {
    // Field-to-field comparison: resolve from data
    rightValue = resolveFieldPath(condition.valueField, data)
  } else {
    // Static value or special value
    rightValue = resolveStaticOrSpecialValue(condition.value, context)
  }

  const result = applyOperator(leftValue, condition.operator, rightValue)

  if (isLevelEnabled('debug')) {
    logger.debug('Simple condition evaluated', {
      field: condition.field,
      operator: condition.operator,
      actualValueType: typeof leftValue,
      passed: result,
    })
  }

  return result
}

/**
 * Evaluate a group condition (AND, OR, NOT)
 */
function evaluateGroupCondition(
  condition: GroupCondition,
  data: unknown,
  context: EvaluationContext,
  depth: number,
  budget: TraversalBudget,
): boolean {
  const { operator, rules } = condition

  if (!rules || rules.length === 0) {
    return true
  }

  logger.debug('Group condition evaluating', { operator, ruleCount: rules.length })

  let result: boolean

  switch (operator) {
    case 'AND':
      result = rules.every((rule) => evaluateExpressionNode(rule, data, context, depth + 1, budget))
      break

    case 'OR':
      result = rules.some((rule) => evaluateExpressionNode(rule, data, context, depth + 1, budget))
      break

    case 'NOT':
      // NOT operator - negate the first rule (or all rules combined with AND)
      if (rules.length === 1) {
        result = !evaluateExpressionNode(rules[0], data, context, depth + 1, budget)
      } else {
        // Multiple rules - combine with AND then negate
        result = !rules.every((rule) => evaluateExpressionNode(rule, data, context, depth + 1, budget))
      }
      break

    default:
      throw new Error(`Unknown logical operator: ${operator}`)
  }

  logger.debug('Group condition evaluated', { operator, passed: result })

  return result
}

/**
 * Resolve a field path from data
 */
function resolveFieldPath(path: string, data: unknown): unknown {
  return getNestedValue(data, path)
}

/**
 * Resolve a static value or special template value
 */
function resolveStaticOrSpecialValue(value: any, context: EvaluationContext): any {
  // If not a string, return as-is (already a value)
  if (typeof value !== 'string') {
    return value
  }

  // Check for special values (template variables)
  if (value.startsWith('{{') && value.endsWith('}}')) {
    return resolveSpecialValue(value, context)
  }

  // Return static string value as-is
  return value
}

/**
 * Apply a comparison operator
 */
function applyOperator(left: any, operator: ComparisonOperator, right: any): boolean {
  switch (operator) {
    case '=':
    case '==':
      return equals(left, right)

    case '!=':
      return !equals(left, right)

    case '>':
      return compare(left, right) > 0

    case '>=':
      return compare(left, right) >= 0

    case '<':
      return compare(left, right) < 0

    case '<=':
      return compare(left, right) <= 0

    case 'IN':
      return isIn(left, right)

    case 'NOT_IN':
      return !isIn(left, right)

    case 'CONTAINS':
      return contains(left, right)

    case 'NOT_CONTAINS':
      return !contains(left, right)

    case 'STARTS_WITH':
      return startsWith(left, right)

    case 'ENDS_WITH':
      return endsWith(left, right)

    case 'MATCHES':
      return matches(left, right)

    case 'IS_EMPTY':
      return isEmpty(left)

    case 'IS_NOT_EMPTY':
      return !isEmpty(left)

    default:
      throw new Error(`Unknown operator: ${operator}`)
  }
}

const MAX_ISO_DATE_STRING_LENGTH = 64

const ANCHORED_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/

type ParsedNumber =
  | { kind: 'zero' }
  | { kind: 'inf'; negative: boolean }
  | { kind: 'finite'; negative: boolean; sigDigits: string; expNeg: boolean; expDigits: string }

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57
}

function stripLeadingZeros(digits: string): string {
  let start = 0
  while (start < digits.length - 1 && digits.charCodeAt(start) === 48) {
    start += 1
  }
  return start === 0 ? digits : digits.slice(start)
}

function addUintToDecimal(digits: string, addend: number): string {
  if (addend === 0) return digits
  let carry = addend
  let i = digits.length - 1
  const suffix: number[] = []
  while (i >= 0 && carry > 0) {
    const sum = (digits.charCodeAt(i) - 48) + carry
    suffix.push(sum % 10)
    carry = Math.floor(sum / 10)
    i -= 1
  }
  const carryPrefix = carry > 0 ? String(carry) : ''
  const untouched = i >= 0 ? digits.slice(0, i + 1) : ''
  suffix.reverse()
  return `${carryPrefix}${untouched}${suffix.join('')}`
}

function subUintFromDecimal(digits: string, subtrahend: number): string {
  if (subtrahend === 0) return digits
  let borrow = subtrahend
  let i = digits.length - 1
  const suffix: number[] = []
  while (i >= 0 && borrow > 0) {
    const digit = digits.charCodeAt(i) - 48
    const stepBorrow = borrow % 10
    let nextBorrow = Math.floor(borrow / 10)
    let diff = digit - stepBorrow
    if (diff < 0) {
      diff += 10
      nextBorrow += 1
    }
    suffix.push(diff)
    borrow = nextBorrow
    i -= 1
  }
  const untouched = i >= 0 ? digits.slice(0, i + 1) : ''
  suffix.reverse()
  return stripLeadingZeros(`${untouched}${suffix.join('')}`)
}

function parseNumericString(raw: string): ParsedNumber | null {
  const trimmed = raw.trim()
  const len = trimmed.length
  if (len === 0) return null

  let idx = 0
  let negative = false
  const firstCode = trimmed.charCodeAt(0)
  if (firstCode === 43 || firstCode === 45) {
    negative = firstCode === 45
    idx = 1
  }

  const intStart = idx
  while (idx < len && isAsciiDigit(trimmed.charCodeAt(idx))) {
    idx += 1
  }
  const intEnd = idx

  let fracStart = idx
  let fracEnd = idx
  if (idx < len && trimmed.charCodeAt(idx) === 46) {
    idx += 1
    fracStart = idx
    while (idx < len && isAsciiDigit(trimmed.charCodeAt(idx))) {
      idx += 1
    }
    fracEnd = idx
  }

  if (intEnd === intStart && fracEnd === fracStart) {
    return null
  }

  let expNeg = false
  let expStart = idx
  let expEnd = idx
  if (idx < len) {
    const expMarker = trimmed.charCodeAt(idx)
    if (expMarker !== 101 && expMarker !== 69) {
      return null
    }
    idx += 1
    if (idx < len) {
      const expSign = trimmed.charCodeAt(idx)
      if (expSign === 43 || expSign === 45) {
        expNeg = expSign === 45
        idx += 1
      }
    }
    expStart = idx
    while (idx < len && isAsciiDigit(trimmed.charCodeAt(idx))) {
      idx += 1
    }
    expEnd = idx
    if (expEnd === expStart) {
      return null
    }
  }

  if (idx !== len) {
    return null
  }

  // Locate first non-zero digit across integer and fractional parts
  let firstNonZeroInInt = -1
  for (let i = intStart; i < intEnd; i += 1) {
    if (trimmed.charCodeAt(i) !== 48) {
      firstNonZeroInInt = i
      break
    }
  }
  let firstNonZeroInFrac = -1
  if (firstNonZeroInInt === -1) {
    for (let i = fracStart; i < fracEnd; i += 1) {
      if (trimmed.charCodeAt(i) !== 48) {
        firstNonZeroInFrac = i
        break
      }
    }
  }
  if (firstNonZeroInInt === -1 && firstNonZeroInFrac === -1) {
    return { kind: 'zero' }
  }

  // Locate last non-zero digit across fractional and integer parts
  let lastNonZeroInFrac = -1
  for (let i = fracEnd - 1; i >= fracStart; i -= 1) {
    if (trimmed.charCodeAt(i) !== 48) {
      lastNonZeroInFrac = i
      break
    }
  }
  let lastNonZeroInInt = -1
  if (lastNonZeroInFrac === -1) {
    for (let i = intEnd - 1; i >= intStart; i -= 1) {
      if (trimmed.charCodeAt(i) !== 48) {
        lastNonZeroInInt = i
        break
      }
    }
  }

  let sigDigits: string
  let mantissaShift: number
  if (firstNonZeroInInt !== -1) {
    mantissaShift = intEnd - 1 - firstNonZeroInInt
    if (lastNonZeroInFrac !== -1) {
      sigDigits = trimmed.slice(firstNonZeroInInt, intEnd) + trimmed.slice(fracStart, lastNonZeroInFrac + 1)
    } else {
      sigDigits = trimmed.slice(firstNonZeroInInt, lastNonZeroInInt + 1)
    }
  } else {
    mantissaShift = -(firstNonZeroInFrac - fracStart + 1)
    sigDigits = trimmed.slice(firstNonZeroInFrac, lastNonZeroInFrac + 1)
  }

  const rawExpDigits = expEnd > expStart ? stripLeadingZeros(trimmed.slice(expStart, expEnd)) : '0'
  if (rawExpDigits.length <= 14) {
    const rawExp = rawExpDigits === '0' ? 0 : (expNeg ? -Number(rawExpDigits) : Number(rawExpDigits))
    const totalExp = rawExp + mantissaShift
    return {
      kind: 'finite',
      negative,
      sigDigits,
      expNeg: totalExp < 0,
      expDigits: String(Math.abs(totalExp)),
    }
  }

  // Exponent magnitude >= 10^14 >> |mantissaShift|, so sign cannot flip
  const sameSign = (mantissaShift >= 0) === !expNeg
  const adjustedExpDigits = sameSign
    ? addUintToDecimal(rawExpDigits, Math.abs(mantissaShift))
    : subUintFromDecimal(rawExpDigits, Math.abs(mantissaShift))
  return {
    kind: 'finite',
    negative,
    sigDigits,
    expNeg,
    expDigits: adjustedExpDigits,
  }
}

function parseNumericOperand(value: unknown): ParsedNumber | null {
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return null
    if (value === Infinity) return { kind: 'inf', negative: false }
    if (value === -Infinity) return { kind: 'inf', negative: true }
    return parseNumericString(String(value))
  }
  if (typeof value === 'string') {
    return parseNumericString(value)
  }
  return null
}

function compareUnsignedDecimalStrings(left: string, right: string): number {
  if (left.length !== right.length) {
    return left.length < right.length ? -1 : 1
  }
  if (left === right) return 0
  return left < right ? -1 : 1
}

function compareParsedNumbers(left: ParsedNumber, right: ParsedNumber): number {
  if (left.kind === 'inf' || right.kind === 'inf') {
    if (left.kind === 'inf' && right.kind === 'inf') {
      if (left.negative === right.negative) return 0
      return left.negative ? -1 : 1
    }
    if (left.kind === 'inf') return left.negative ? -1 : 1
    return right.kind === 'inf' && right.negative ? 1 : -1
  }

  if (left.kind === 'zero') {
    return right.kind === 'zero' ? 0 : (right.negative ? 1 : -1)
  }
  if (right.kind === 'zero') {
    return left.negative ? -1 : 1
  }

  if (left.negative !== right.negative) {
    return left.negative ? -1 : 1
  }

  let magCmp: number
  if (left.expNeg !== right.expNeg) {
    magCmp = left.expNeg ? -1 : 1
  } else {
    const expRawCmp = compareUnsignedDecimalStrings(left.expDigits, right.expDigits)
    const expCmp = left.expNeg ? -expRawCmp : expRawCmp
    if (expCmp !== 0) {
      magCmp = expCmp
    } else if (left.sigDigits === right.sigDigits) {
      magCmp = 0
    } else {
      magCmp = left.sigDigits < right.sigDigits ? -1 : 1
    }
  }

  return left.negative ? -magCmp : magCmp
}

function parseBooleanTokenOperand(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'true') return true
    if (normalized === 'false') return false
  }
  return null
}

function toTimestamp(value: unknown): number | null {
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isNaN(time) ? null : time
  }
  if (isDateString(value)) {
    const time = Date.parse(value)
    return Number.isNaN(time) ? null : time
  }
  return null
}

/**
 * Equality comparison (handles different types safely)
 */
function equals(left: any, right: any): boolean {
  // Handle null/undefined
  if (left == null && right == null) return true
  if (left == null || right == null) return false

  // Date comparison (supports Date vs Date and Date vs anchored ISO date string)
  if (left instanceof Date || right instanceof Date) {
    const leftTs = toTimestamp(left)
    const rightTs = toTimestamp(right)
    if (leftTs === null || rightTs === null) return false
    return leftTs === rightTs
  }

  // Boolean comparison: allow boolean vs 'true'/'false' strings, never boolean vs number
  if (typeof left === 'boolean' || typeof right === 'boolean') {
    const leftBool = parseBooleanTokenOperand(left)
    const rightBool = parseBooleanTokenOperand(right)
    if (leftBool === null || rightBool === null) return false
    return leftBool === rightBool
  }

  // Exact numeric/decimal comparison (excludes booleans, arrays, blank strings, objects)
  const leftNumber = parseNumericOperand(left)
  const rightNumber = parseNumericOperand(right)
  if (leftNumber && rightNumber) {
    return compareParsedNumbers(leftNumber, rightNumber) === 0
  }

  // Anchored ISO date string equality (e.g. '2026-05-01' vs '2026-05-01T00:00:00.000Z')
  if (isDateString(left) && isDateString(right)) {
    const leftTs = toTimestamp(left)
    const rightTs = toTimestamp(right)
    if (leftTs !== null && rightTs !== null) {
      return leftTs === rightTs
    }
  }

  // Strict comparison (case-sensitive for strings)
  return left === right
}

/**
 * Comparison for ordering (>, <, >=, <=)
 */
function compare(left: any, right: any): number {
  // Missing values are unordered (all <, <=, >, >= evaluate to false)
  if (left == null || right == null) return NaN

  // Booleans are unordered
  if (typeof left === 'boolean' || typeof right === 'boolean') return NaN

  // Date & anchored ISO date string comparison (including Date vs {{today}}/{{now}})
  const leftTs = toTimestamp(left)
  const rightTs = toTimestamp(right)
  if (leftTs !== null && rightTs !== null) {
    return leftTs - rightTs
  }
  if (left instanceof Date || right instanceof Date) {
    return NaN
  }

  // Strict numeric / exact decimal comparison (excludes blank strings, arrays, objects)
  const leftNumber = parseNumericOperand(left)
  const rightNumber = parseNumericOperand(right)
  if (leftNumber && rightNumber) {
    return compareParsedNumbers(leftNumber, rightNumber)
  }

  // Never fall through to lexicographical comparison when one side is numeric and the other is blank/non-numeric
  if (typeof left === 'number' || typeof right === 'number') {
    return NaN
  }

  // Only compare strings lexicographically
  if (typeof left === 'string' && typeof right === 'string') {
    if (left.trim() === '' !== (right.trim() === '')) {
      if (leftNumber || rightNumber) return NaN
    }
    return left.localeCompare(right)
  }

  return NaN
}

/**
 * Check if value is in array
 */
function isIn(value: any, array: any): boolean {
  if (!Array.isArray(array)) {
    return false
  }

  return array.some((item) => equals(value, item))
}

/**
 * Check if array/string contains value
 */
function contains(container: any, value: any): boolean {
  if (container == null) return false

  // Array contains
  if (Array.isArray(container)) {
    return container.some((item) => equals(item, value))
  }

  // String contains
  if (typeof container === 'string') {
    return container.includes(String(value))
  }

  return false
}

/**
 * Check if string starts with value
 */
function startsWith(str: any, prefix: any): boolean {
  if (str == null || prefix == null) return false

  return String(str).startsWith(String(prefix))
}

/**
 * Check if string ends with value
 */
function endsWith(str: any, suffix: any): boolean {
  if (str == null || suffix == null) return false

  return String(str).endsWith(String(suffix))
}

const MAX_REGEX_LENGTH = 200
const MAX_REGEX_INPUT_LENGTH = 10_000

/**
 * Check if string matches regex pattern (with ReDoS protection)
 */
function matches(str: any, pattern: any): boolean {
  if (str == null || pattern == null) return false

  try {
    const patternStr = String(pattern)

    // Prevent overly long patterns
    if (patternStr.length > MAX_REGEX_LENGTH) {
      return false
    }

    const testStr = String(str)
    if (testStr.length > MAX_REGEX_INPUT_LENGTH) {
      return false
    }

    const result = testLinearRegex(patternStr, testStr, {
      maxPatternLength: MAX_REGEX_LENGTH,
      maxInputLength: MAX_REGEX_INPUT_LENGTH,
    })
    return result.ok ? result.matched : false
  } catch (error) {
    // Log the error for debugging but don't expose to user
    const message = error instanceof Error ? error.message : 'Unknown error'
    if (process.env.NODE_ENV !== 'test') {
      logger.error('Regex matching failed', { message })
    }
    return false
  }
}

/**
 * Check if value is empty (null, undefined, empty string, empty array, empty object)
 */
function isEmpty(value: any): boolean {
  if (value == null) return true

  if (typeof value === 'string') return value.trim() === ''

  if (Array.isArray(value)) return value.length === 0

  if (typeof value === 'object') return Object.keys(value).length === 0

  return false
}

/**
 * Check if string is a strictly anchored ISO date/timestamp string
 */
function isDateString(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length < 10 || value.length > MAX_ISO_DATE_STRING_LENGTH) return false

  if (ANCHORED_ISO_DATE_RE.test(value)) {
    const time = Date.parse(value)
    return !Number.isNaN(time)
  }

  return false
}
