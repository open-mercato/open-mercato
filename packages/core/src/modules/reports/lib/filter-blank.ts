import type { FilterExpr } from '@open-mercato/shared/modules/reports/dsl'

type LiteralFilter = Extract<FilterExpr, { kind: 'literal' }>
type LiteralShape = { op: LiteralFilter['op']; value?: unknown }

const VALUELESS_OPS = new Set(['is_null', 'is_not_null'])

function isBlankValue(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

/**
 * A literal filter whose value is still empty (a new filter, an empty pick list,
 * a `between` with a missing bound) is not finished yet. It constrains nothing:
 * it is skipped at bind time instead of matching `field = null`, which would
 * hide every row while the author is still choosing a value.
 */
export function isBlankLiteralFilter(filter: LiteralShape): boolean {
  if (VALUELESS_OPS.has(filter.op)) return false
  if (filter.op === 'between') {
    const range = filter.value as { from?: unknown; to?: unknown } | null | undefined
    return !range || typeof range !== 'object' || isBlankValue(range.from) || isBlankValue(range.to)
  }
  return isBlankValue(filter.value)
}
