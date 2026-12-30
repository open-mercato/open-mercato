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

export const MAX_NUMERIC_STRING_LENGTH = 64
const MAX_ISO_DATE_STRING_LENGTH = 64

const NUMERIC_STRING_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const EXACT_DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/
const ANCHORED_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/

function stripLeadingZeros(digits: string): string {
  let start = 0
  while (start < digits.length - 1 && digits.charCodeAt(start) === 48) {
    start += 1
  }
  return start === 0 ? digits : digits.slice(start)
}

function stripTrailingZeros(digits: string): string {
  let end = digits.length
  while (end > 0 && digits.charCodeAt(end - 1) === 48) {
    end -= 1
  }
  return end === digits.length ? digits : digits.slice(0, end)
}

function isNumericOperand(value: unknown): value is number | string {
  if (typeof value === 'number') {
    return !Number.isNaN(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return (
      trimmed.length > 0 &&
      trimmed.length <= MAX_NUMERIC_STRING_LENGTH &&
      NUMERIC_STRING_RE.test(trimmed)
    )
  }
  return false
}

function parseExactDecimal(value: number | string): { negative: boolean; intPart: string; fracPart: string } | null {
  const raw = typeof value === 'number'
    ? (Number.isFinite(value) ? String(value) : '')
    : value.trim()
  if (raw.length === 0 || raw.length > MAX_NUMERIC_STRING_LENGTH) {
    return null
  }
  const normalized = raw.startsWith('.')
    ? `0${raw}`
    : raw.startsWith('+.')
      ? `+0${raw.slice(1)}`
      : raw.startsWith('-.')
        ? `-0${raw.slice(1)}`
        : raw
  const match = EXACT_DECIMAL_RE.exec(normalized)
  if (!match) return null
  const sign = match[1]
  const intPart = stripLeadingZeros(match[2])
  const fracPart = stripTrailingZeros(match[3] ?? '')
  const isZero = intPart === '0' && fracPart.length === 0
  return {
    negative: !isZero && sign === '-',
    intPart,
    fracPart,
  }
}

function compareNumericValues(left: number | string, right: number | string): number {
  const leftDecimal = parseExactDecimal(left)
  const rightDecimal = parseExactDecimal(right)
  if (leftDecimal && rightDecimal) {
    const scale = Math.max(leftDecimal.fracPart.length, rightDecimal.fracPart.length)
    const leftScaled = BigInt(`${leftDecimal.negative ? '-' : ''}${leftDecimal.intPart}${leftDecimal.fracPart.padEnd(scale, '0')}`)
    const rightScaled = BigInt(`${rightDecimal.negative ? '-' : ''}${rightDecimal.intPart}${rightDecimal.fracPart.padEnd(scale, '0')}`)
    if (leftScaled < rightScaled) return -1
    if (leftScaled > rightScaled) return 1
    return 0
  }
  const leftNum = Number(left)
  const rightNum = Number(right)
  if (Number.isNaN(leftNum) || Number.isNaN(rightNum)) return NaN
  return leftNum - rightNum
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
  if (isNumericOperand(left) && isNumericOperand(right)) {
    return compareNumericValues(left, right) === 0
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
  if (isNumericOperand(left) && isNumericOperand(right)) {
    return compareNumericValues(left, right)
  }

  // Never fall through to lexicographical comparison when one side is numeric and the other is blank/non-numeric
  if (typeof left === 'number' || typeof right === 'number') {
    return NaN
  }

  // Only compare strings lexicographically
  if (typeof left === 'string' && typeof right === 'string') {
    if (left.trim() === '' !== (right.trim() === '')) {
      if (isNumericOperand(left) || isNumericOperand(right)) return NaN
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
