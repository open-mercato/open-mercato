import { sql, type RawBuilder } from 'kysely'
import type { BucketDef } from '@open-mercato/shared/modules/reports/dsl'
import { dateDiffUnit, FormulaError, type FormulaNode, type FormulaValueType } from '../formula'

/**
 * SQL compilation of checked formula ASTs and bucket definitions. Every
 * literal is a bound parameter with an explicit cast; operators, function
 * names and DATE_DIFF units come from fixed whitelists, never from input.
 */

export type TypedSql = { sql: RawBuilder<unknown>; type: FormulaValueType }
export type SqlIdentifierResolver = (name: string) => TypedSql

const COMPARISON_SQL: Record<string, string> = { '=': '=', '!=': '<>', '<': '<', '<=': '<=', '>': '>', '>=': '>=' }
const ARITHMETIC_SQL: Record<string, string> = { '+': '+', '-': '-', '*': '*' }

export function compileFormulaSql(node: FormulaNode, resolve: SqlIdentifierResolver, timezone: string): RawBuilder<unknown> {
  const visit = (current: FormulaNode): RawBuilder<unknown> => {
    switch (current.type) {
      case 'number':
        return sql`${current.value}::numeric`
      case 'string':
        return sql`${current.value}::text`
      case 'boolean':
        return sql`${current.value}::boolean`
      case 'null':
        return sql`null`
      case 'ident':
        return resolve(current.name).sql
      case 'neg':
        return sql`(-(${visit(current.operand)}))`
      case 'not':
        return sql`(not (${visit(current.operand)}))`
      case 'arith': {
        const left = visit(current.left)
        const right = visit(current.right)
        if (current.op === '/') return sql`((${left})::numeric / nullif((${right})::numeric, 0))`
        return sql`((${left})::numeric ${sql.raw(ARITHMETIC_SQL[current.op])} (${right})::numeric)`
      }
      case 'compare': {
        const op = COMPARISON_SQL[current.op]
        if (!op) throw new FormulaError('syntax', 'Invalid comparison')
        return sql`((${visit(current.left)}) ${sql.raw(op)} (${visit(current.right)}))`
      }
      case 'logic':
        return sql`((${visit(current.left)}) ${sql.raw(current.op === 'and' ? 'and' : 'or')} (${visit(current.right)}))`
      case 'call':
        return compileCall(current, visit, timezone)
    }
  }
  return visit(node)
}

function compileCall(
  node: Extract<FormulaNode, { type: 'call' }>,
  visit: (node: FormulaNode) => RawBuilder<unknown>,
  timezone: string,
): RawBuilder<unknown> {
  const args = node.args
  switch (node.fn) {
    case 'IF':
      return sql`(case when (${visit(args[0])}) then ${visit(args[1])} else ${visit(args[2])} end)`
    case 'ROUND': {
      const digits = args[1] && args[1].type === 'number' ? Math.trunc(args[1].value) : 0
      return sql`round((${visit(args[0])})::numeric, ${digits}::int)`
    }
    case 'ABS':
      return sql`abs((${visit(args[0])})::numeric)`
    case 'COALESCE':
      return sql`coalesce(${sql.join(args.map((arg) => visit(arg)), sql`, `)})`
    case 'DATE_DIFF': {
      const from = sql`(${visit(args[1])})::timestamp`
      const to = sql`(${visit(args[2])})::timestamp`
      switch (dateDiffUnit(args[0])) {
        case 'hour':
          return sql`trunc(extract(epoch from (${to} - ${from})) / 3600)`
        case 'day':
          return sql`trunc(extract(epoch from (${to} - ${from})) / 86400)`
        case 'week':
          return sql`trunc(extract(epoch from (${to} - ${from})) / 604800)`
        case 'month':
          return sql`(extract(year from age(${to}, ${from})) * 12 + extract(month from age(${to}, ${from})))`
        case 'quarter':
          return sql`trunc((extract(year from age(${to}, ${from})) * 12 + extract(month from age(${to}, ${from}))) / 3)`
        case 'year':
          return sql`extract(year from age(${to}, ${from}))`
      }
      throw new FormulaError('type_mismatch', 'Invalid DATE_DIFF unit')
    }
    case 'TODAY':
      return sql`(now() at time zone ${timezone})::date`
  }
}

/**
 * Bucket as a `CASE` expression over `input`. Ranges match `value ≤ upTo`
 * (first range wins, numeric view of the field); value groups match by
 * equality. Unmatched and empty values get `otherLabel` (or null).
 */
export function compileBucketSql(bucket: BucketDef, input: RawBuilder<unknown>, numericInput: RawBuilder<unknown>): RawBuilder<unknown> {
  const other = bucket.otherLabel !== undefined && bucket.otherLabel !== '' ? sql`${bucket.otherLabel}::text` : sql`null::text`
  const branches: RawBuilder<unknown>[] = []
  if (bucket.kind === 'ranges') {
    for (const range of bucket.ranges ?? []) {
      branches.push(sql`when (${numericInput}) <= ${range.upTo}::numeric then ${range.label}::text`)
    }
  } else {
    for (const group of bucket.groups ?? []) {
      if (!group.values.length) continue
      const list = sql.join(group.values.map((value) => sql`${String(value)}`), sql`, `)
      branches.push(sql`when (${input})::text in (${list}) then ${group.label}::text`)
    }
  }
  if (!branches.length) return other
  return sql`(case ${sql.join(branches, sql` `)} else ${other} end)`
}
