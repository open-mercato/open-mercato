/**
 * Operator-aware text <-> operand conversion for trigger filter conditions.
 *
 * `evaluateFilterConditions` compares operands by type: gt/gte/lt/lte need a
 * number, in/notIn need an array, and text operators need a string. The editor
 * only has a text box, so these helpers turn what the user typed into the
 * operand its operator compares against, and render a stored operand back to
 * text that parses to the same value.
 */

const NUMERIC_OPERATORS = new Set(['gt', 'gte', 'lt', 'lte'])
const LIST_OPERATORS = new Set(['in', 'notIn'])
const JSON_OPERATORS = new Set(['eq', 'neq', 'in', 'notIn'])

function parseJsonLiteral(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const DECIMAL_PATTERN = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i

function parseNumber(text: string): number | null {
  const trimmed = text.trim()
  if (!DECIMAL_PATTERN.test(trimmed)) return null
  const numeric = Number(trimmed)
  return Number.isFinite(numeric) ? numeric : null
}

export function parseTriggerOperand(operator: string, text: string): unknown {
  if (NUMERIC_OPERATORS.has(operator)) return parseNumber(text) ?? text
  if (!JSON_OPERATORS.has(operator)) return text
  if (!LIST_OPERATORS.has(operator)) return parseJsonLiteral(text)
  const trimmed = text.trim()
  if (trimmed === '') return text
  const parsed = parseJsonLiteral(trimmed)
  if (Array.isArray(parsed)) return parsed
  if (trimmed.startsWith('[')) return text
  return text
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .map(parseJsonLiteral)
}

export function formatTriggerOperand(operator: string, value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') {
    if (!JSON_OPERATORS.has(operator)) return value
    return parseJsonLiteral(value) === value ? value : JSON.stringify(value)
  }
  return JSON.stringify(value) ?? String(value)
}

export function retargetTriggerOperand(operator: string, value: unknown): unknown {
  return parseTriggerOperand(operator, formatTriggerOperand(operator, value))
}

export type TriggerOperandProblem = 'number' | 'list' | 'text'

export function findTriggerOperandProblem(operator: string, value: unknown): TriggerOperandProblem | null {
  if (value === '' || value === undefined) return null
  if (NUMERIC_OPERATORS.has(operator)) return typeof value === 'number' && Number.isFinite(value) ? null : 'number'
  if (LIST_OPERATORS.has(operator)) return Array.isArray(value) ? null : 'list'
  if (JSON_OPERATORS.has(operator) && typeof value === 'string' && typeof parseJsonLiteral(value.trim()) !== 'string') return 'text'
  return null
}
