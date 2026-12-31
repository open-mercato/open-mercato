import type { FilterExpr, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'

/**
 * Custom filter logic (Salesforce style): filters are numbered by their
 * 1-based position in `definition.filters` and combined with
 * `AND` / `OR` / `NOT` and parentheses, e.g. `1 AND (2 OR 3)`.
 * `AND` binds tighter than `OR`.
 */

export const FILTER_LOGIC_MAX_FILTERS = 20
export const FILTER_LOGIC_MAX_DEPTH = 5
export const FILTER_LOGIC_MAX_LENGTH = 500

export type FilterLogicNode =
  | { kind: 'ref'; index: number }
  | { kind: 'and' | 'or'; children: FilterLogicNode[] }
  | { kind: 'not'; child: FilterLogicNode }

export type FilterLogicErrorCode =
  | 'empty'
  | 'too_long'
  | 'unexpected_token'
  | 'unexpected_end'
  | 'unknown_filter'
  | 'unused_filter'
  | 'too_deep'
  | 'too_many_filters'

export class FilterLogicError extends Error {
  code = 'REPORT_FILTER_LOGIC_INVALID' as const
  constructor(
    readonly reason: FilterLogicErrorCode,
    message: string,
    readonly position?: number,
    readonly filterNumber?: number,
  ) {
    super(message)
  }
}

type Token = { type: 'num'; value: number; pos: number } | { type: 'and' | 'or' | 'not' | 'lparen' | 'rparen'; pos: number }

function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < input.length) {
    const ch = input[index]
    if (/\s/.test(ch)) {
      index += 1
      continue
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', pos: index })
      index += 1
      continue
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', pos: index })
      index += 1
      continue
    }
    if (/[0-9]/.test(ch)) {
      const start = index
      while (index < input.length && /[0-9]/.test(input[index])) index += 1
      tokens.push({ type: 'num', value: Number(input.slice(start, index)), pos: start })
      continue
    }
    if (/[a-zA-Z]/.test(ch)) {
      const start = index
      while (index < input.length && /[a-zA-Z]/.test(input[index])) index += 1
      const word = input.slice(start, index).toLowerCase()
      if (word === 'and' || word === 'or' || word === 'not') {
        tokens.push({ type: word, pos: start })
        continue
      }
      throw new FilterLogicError('unexpected_token', `Unexpected word '${input.slice(start, index)}'`, start)
    }
    throw new FilterLogicError('unexpected_token', `Unexpected character '${ch}'`, index)
  }
  return tokens
}

/**
 * Parse `logic` against `filterCount` numbered filters. Every number must
 * address a filter; with `requireAll`, every filter must be referenced
 * (Salesforce rule, enforced at save time).
 */
export function parseFilterLogic(logic: string, filterCount: number, options: { requireAll?: boolean } = {}): FilterLogicNode {
  const text = logic.trim()
  if (!text) throw new FilterLogicError('empty', 'Filter logic is empty')
  if (text.length > FILTER_LOGIC_MAX_LENGTH) throw new FilterLogicError('too_long', 'Filter logic is too long')
  if (filterCount > FILTER_LOGIC_MAX_FILTERS) {
    throw new FilterLogicError('too_many_filters', `Filter logic supports at most ${FILTER_LOGIC_MAX_FILTERS} filters`)
  }
  const tokens = tokenize(text)
  let cursor = 0
  const used = new Set<number>()

  const peek = () => tokens[cursor]
  const parseOr = (depth: number): FilterLogicNode => {
    const children = [parseAnd(depth)]
    while (peek()?.type === 'or') {
      cursor += 1
      children.push(parseAnd(depth))
    }
    return children.length === 1 ? children[0] : { kind: 'or', children }
  }
  const parseAnd = (depth: number): FilterLogicNode => {
    const children = [parseUnary(depth)]
    while (peek()?.type === 'and') {
      cursor += 1
      children.push(parseUnary(depth))
    }
    return children.length === 1 ? children[0] : { kind: 'and', children }
  }
  const parseUnary = (depth: number): FilterLogicNode => {
    const token = peek()
    if (!token) throw new FilterLogicError('unexpected_end', 'Filter logic ends unexpectedly', text.length)
    if (token.type === 'not') {
      cursor += 1
      return { kind: 'not', child: parseUnary(depth) }
    }
    if (token.type === 'lparen') {
      if (depth + 1 > FILTER_LOGIC_MAX_DEPTH) {
        throw new FilterLogicError('too_deep', `Filter logic nests deeper than ${FILTER_LOGIC_MAX_DEPTH} levels`, token.pos)
      }
      cursor += 1
      const inner = parseOr(depth + 1)
      const close = peek()
      if (!close) throw new FilterLogicError('unexpected_end', 'Missing closing parenthesis', text.length)
      if (close.type !== 'rparen') throw new FilterLogicError('unexpected_token', 'Expected a closing parenthesis', close.pos)
      cursor += 1
      return inner
    }
    if (token.type === 'num') {
      cursor += 1
      if (token.value < 1 || token.value > filterCount) {
        throw new FilterLogicError('unknown_filter', `Filter ${token.value} does not exist`, token.pos, token.value)
      }
      used.add(token.value)
      return { kind: 'ref', index: token.value - 1 }
    }
    throw new FilterLogicError('unexpected_token', 'Expected a filter number, NOT or a parenthesis', token.pos)
  }

  const tree = parseOr(0)
  const rest = peek()
  if (rest) throw new FilterLogicError('unexpected_token', 'Unexpected input after the expression', rest.pos)
  if (options.requireAll) {
    for (let number = 1; number <= filterCount; number += 1) {
      if (!used.has(number)) throw new FilterLogicError('unused_filter', `Filter ${number} is not used in the filter logic`, undefined, number)
    }
  }
  return tree
}

const NEGATED_OPS: Partial<Record<string, string>> = {
  eq: 'ne',
  ne: 'eq',
  in: 'nin',
  nin: 'in',
  gt: 'lte',
  gte: 'lt',
  lt: 'gte',
  lte: 'gt',
  is_null: 'is_not_null',
  is_not_null: 'is_null',
}

/**
 * Push a NOT down to the leaves (De Morgan): filter expressions have no NOT
 * node, so every negation must land on an invertible literal operator.
 */
function negate(filter: FilterExpr): FilterExpr {
  if (filter.kind === 'group') {
    return { kind: 'group', op: filter.op === 'and' ? 'or' : 'and', children: filter.children.map(negate) }
  }
  if (filter.kind === 'literal' || filter.kind === 'parameter') {
    const op = NEGATED_OPS[filter.op]
    if (!op) throw new FilterLogicError('unexpected_token', `NOT cannot be applied to a '${filter.op}' filter`)
    return { ...filter, op: op as typeof filter.op }
  }
  throw new FilterLogicError('unexpected_token', `NOT cannot be applied to a ${filter.kind} filter`)
}

function toExpr(node: FilterLogicNode, filters: readonly FilterExpr[]): FilterExpr {
  switch (node.kind) {
    case 'ref':
      return filters[node.index]
    case 'not':
      return negate(toExpr(node.child, filters))
    default:
      return { kind: 'group', op: node.kind, children: node.children.map((child) => toExpr(child, filters)) }
  }
}

function collectRefs(node: FilterLogicNode, into: Set<number>): void {
  if (node.kind === 'ref') into.add(node.index)
  else if (node.kind === 'not') collectRefs(node.child, into)
  else node.children.forEach((child) => collectRefs(child, into))
}

/**
 * Filters as the executor sees them: with `filterLogic`, the referenced
 * filters become one group tree; filters the logic does not reference (e.g.
 * drill-down or dashboard filters appended at run time) are ANDed.
 */
export function applyFilterLogic(filters: readonly FilterExpr[], logic: string | undefined): FilterExpr[] {
  if (!logic || !logic.trim() || filters.length === 0) return [...filters]
  const tree = parseFilterLogic(logic, Math.min(filters.length, FILTER_LOGIC_MAX_FILTERS))
  const used = new Set<number>()
  collectRefs(tree, used)
  return [toExpr(tree, filters), ...filters.filter((_, index) => !used.has(index))]
}

/** Definition filters with the filter logic applied (the executor's input). */
export function logicalFilters(definition: Pick<ReportDefinition, 'filters' | 'filterLogic'>): FilterExpr[] {
  return applyFilterLogic(definition.filters ?? [], definition.filterLogic)
}

/** Whether a filter list needs the SQL condition tree (any OR group). */
export function hasOrGroup(filters: readonly FilterExpr[]): boolean {
  return filters.some((filter) => filter.kind === 'group' && (filter.op === 'or' || hasOrGroup(filter.children)))
}
