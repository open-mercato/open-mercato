import { sql, type RawBuilder } from 'kysely'

export const ARRAY_BOUND_LIST_THRESHOLD = 5000

/**
 * PostgreSQL allows 65,535 bind parameters per statement, and `in (...)` uses one per value.
 * A large list of strings is therefore bound as a single array parameter. No cast is applied, so
 * the database infers the element type from the column. Returns `null` when the caller should keep
 * the plain `in` / `not in` form: short lists, non-string values, or a computed SQL expression.
 */
export function buildArrayBoundListPredicate(
  column: string | RawBuilder<unknown>,
  op: 'in' | 'nin',
  values: readonly unknown[],
): RawBuilder<boolean> | null {
  if (typeof column !== 'string') return null
  if (values.length <= ARRAY_BOUND_LIST_THRESHOLD) return null
  if (!values.every((value) => typeof value === 'string')) return null
  return op === 'in'
    ? sql<boolean>`${sql.ref(column)} = any(${sql.val(values)})`
    : sql<boolean>`${sql.ref(column)} <> all(${sql.val(values)})`
}

export function normalizeMembership(op: 'in' | 'nin', value: unknown) {
  const values = Array.isArray(value) ? value : [value]
  return {
    values,
    operator: op === 'in' ? 'in' as const : 'not in' as const,
    constant: values.length === 0 ? op === 'nin' : undefined,
  }
}
