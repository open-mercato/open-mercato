import type { ConditionExpression, GroupCondition, SimpleCondition, TranslatorFn } from './conditionValidation'
import { isGroupCondition } from './conditionValidation'

const OPERATOR_WORD_KEYS: Record<string, string> = {
  '=': 'business_rules.components.conditionSummary.op.equals',
  '==': 'business_rules.components.conditionSummary.op.equalsStrict',
  '!=': 'business_rules.components.conditionSummary.op.notEquals',
  '>': 'business_rules.components.conditionSummary.op.greaterThan',
  '>=': 'business_rules.components.conditionSummary.op.greaterThanOrEqual',
  '<': 'business_rules.components.conditionSummary.op.lessThan',
  '<=': 'business_rules.components.conditionSummary.op.lessThanOrEqual',
  IN: 'business_rules.components.conditionSummary.op.in',
  NOT_IN: 'business_rules.components.conditionSummary.op.notIn',
  CONTAINS: 'business_rules.components.conditionSummary.op.contains',
  NOT_CONTAINS: 'business_rules.components.conditionSummary.op.notContains',
  STARTS_WITH: 'business_rules.components.conditionSummary.op.startsWith',
  ENDS_WITH: 'business_rules.components.conditionSummary.op.endsWith',
  MATCHES: 'business_rules.components.conditionSummary.op.matches',
  IS_EMPTY: 'business_rules.components.conditionSummary.op.isEmpty',
  IS_NOT_EMPTY: 'business_rules.components.conditionSummary.op.isNotEmpty',
}

const VALUELESS_OPERATORS = new Set(['IS_EMPTY', 'IS_NOT_EMPTY'])

const PLACEHOLDER = '…'

function formatScalar(value: unknown): string {
  if (value === null || value === undefined || value === '') return PLACEHOLDER
  if (typeof value === 'string') return `"${value}"`
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

export function joinWords(values: string[], conjunction: string): string {
  if (values.length === 0) return PLACEHOLDER
  if (values.length === 1) return values[0]
  return `${values.slice(0, -1).join(', ')} ${conjunction} ${values[values.length - 1]}`
}

function describeValue(condition: SimpleCondition, t: TranslatorFn): string {
  if (condition.valueField) {
    return t('business_rules.components.conditionSummary.fieldValue', { field: condition.valueField })
  }
  if (Array.isArray(condition.value)) {
    const conjunction = condition.operator === 'NOT_IN'
      ? t('business_rules.components.conditionSummary.word.nor')
      : t('business_rules.components.conditionSummary.word.or')
    return joinWords(condition.value.map(formatScalar), conjunction)
  }
  return formatScalar(condition.value)
}

function describeSimple(condition: SimpleCondition, t: TranslatorFn): string {
  const field = condition.field?.trim() ? condition.field.trim() : PLACEHOLDER
  const wordKey = OPERATOR_WORD_KEYS[condition.operator]
  const operator = wordKey ? t(wordKey) : condition.operator
  if (VALUELESS_OPERATORS.has(condition.operator)) return `${field} ${operator}`
  return `${field} ${operator} ${describeValue(condition, t)}`
}

function describeGroup(group: GroupCondition, t: TranslatorFn, nested: boolean): string {
  const parts = group.rules.map((rule) => describeExpression(rule, t, true))
  if (group.operator === 'NOT') {
    return t('business_rules.components.conditionSummary.not', {
      rules: joinWords(parts, t('business_rules.components.conditionSummary.word.and')),
    })
  }
  const conjunction = group.operator === 'OR'
    ? t('business_rules.components.conditionSummary.word.or')
    : t('business_rules.components.conditionSummary.word.and')
  const joined = joinWords(parts, conjunction)
  return nested && parts.length > 1 ? `(${joined})` : joined
}

function describeExpression(expression: ConditionExpression, t: TranslatorFn, nested: boolean): string {
  if (isGroupCondition(expression)) return describeGroup(expression, t, nested)
  return describeSimple(expression as SimpleCondition, t)
}

/**
 * Plain-language sentence for a condition tree, e.g.
 * `status is "ACTIVE" and (total is at least 100 or tier is any of "gold" or "vip")`.
 * Returns null when the tree has no rules.
 */
export function describeConditionExpression(
  expression: GroupCondition | null | undefined,
  t: TranslatorFn,
): string | null {
  if (!expression || !Array.isArray(expression.rules) || expression.rules.length === 0) return null
  const sentence = describeGroup(expression, t, false)
  return sentence.charAt(0).toUpperCase() + sentence.slice(1)
}
