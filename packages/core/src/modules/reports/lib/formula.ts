import type { Dataset, DatasetField, FormulaKind } from '@open-mercato/shared/modules/reports/dsl'

/**
 * Report formulas: a small whitelisted expression language parsed by a
 * hand-written recursive-descent parser into an AST. There is no `eval` and
 * no SQL passthrough: row-level formulas compile to SQL from the AST
 * (`sql/formula-sql.ts`) with every literal bound, summary formulas evaluate
 * over aggregated rows in JS (`evaluateFormula`).
 *
 * Grammar (precedence low → high):
 *   or      := and ( OR and )*
 *   and     := not ( AND not )*
 *   not     := NOT not | compare
 *   compare := sum ( ( = | == | != | <> | < | <= | > | >= ) sum )?
 *   sum     := product ( ( + | - ) product )*
 *   product := unary ( ( * | / ) unary )*
 *   unary   := - unary | primary
 *   primary := number | 'text' | "text" | TRUE | FALSE | NULL
 *            | identifier | FUNCTION ( args ) | ( or )
 */

export const FORMULA_MAX_LENGTH = 1000
export const FORMULA_MAX_DEPTH = 20
export const FORMULA_MAX_NODES = 200
export const FORMULA_FUNCTIONS = ['IF', 'ROUND', 'ABS', 'COALESCE', 'DATE_DIFF', 'TODAY'] as const
export type FormulaFunction = (typeof FORMULA_FUNCTIONS)[number]
export const DATE_DIFF_UNITS = ['hour', 'day', 'week', 'month', 'quarter', 'year'] as const
export type DateDiffUnit = (typeof DATE_DIFF_UNITS)[number]

export type ComparisonOp = '=' | '!=' | '<' | '<=' | '>' | '>='
export type ArithmeticOp = '+' | '-' | '*' | '/'

export type FormulaNode =
  | { type: 'number'; value: number; pos: number }
  | { type: 'string'; value: string; pos: number }
  | { type: 'boolean'; value: boolean; pos: number }
  | { type: 'null'; pos: number }
  | { type: 'ident'; name: string; pos: number }
  | { type: 'neg'; operand: FormulaNode; pos: number }
  | { type: 'not'; operand: FormulaNode; pos: number }
  | { type: 'arith'; op: ArithmeticOp; left: FormulaNode; right: FormulaNode; pos: number }
  | { type: 'compare'; op: ComparisonOp; left: FormulaNode; right: FormulaNode; pos: number }
  | { type: 'logic'; op: 'and' | 'or'; left: FormulaNode; right: FormulaNode; pos: number }
  | { type: 'call'; fn: FormulaFunction; args: FormulaNode[]; pos: number }

export type FormulaValueType = 'number' | 'text' | 'date' | 'boolean' | 'null'

export type FormulaErrorReason =
  | 'empty'
  | 'too_long'
  | 'too_complex'
  | 'syntax'
  | 'unknown_identifier'
  | 'unknown_function'
  | 'arity'
  | 'type_mismatch'
  | 'not_allowed'

export class FormulaError extends Error {
  code = 'REPORT_FORMULA_INVALID' as const
  constructor(
    readonly reason: FormulaErrorReason,
    message: string,
    readonly position?: number,
    readonly identifier?: string,
  ) {
    super(message)
  }
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

type Token =
  | { kind: 'number'; value: number; pos: number }
  | { kind: 'string'; value: string; pos: number }
  | { kind: 'word'; value: string; pos: number }
  | { kind: 'op'; value: string; pos: number }

const OPERATORS = ['<=', '>=', '!=', '<>', '==', '+', '-', '*', '/', '(', ')', ',', '=', '<', '>']
const IDENTIFIER_START = /[A-Za-z_]/
const IDENTIFIER_PART = /[A-Za-z0-9_.:]/

function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  let index = 0
  while (index < input.length) {
    const ch = input[index]
    if (/\s/.test(ch)) {
      index += 1
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(input[index + 1] ?? ''))) {
      const start = index
      while (index < input.length && /[0-9]/.test(input[index])) index += 1
      if (input[index] === '.') {
        index += 1
        while (index < input.length && /[0-9]/.test(input[index])) index += 1
      }
      const value = Number(input.slice(start, index))
      if (!Number.isFinite(value)) throw new FormulaError('syntax', 'Invalid number', start)
      tokens.push({ kind: 'number', value, pos: start })
      continue
    }
    if (ch === "'" || ch === '"') {
      const start = index
      const quote = ch
      index += 1
      let value = ''
      let closed = false
      while (index < input.length) {
        const current = input[index]
        if (current === '\\' && index + 1 < input.length) {
          value += input[index + 1]
          index += 2
          continue
        }
        if (current === quote) {
          if (input[index + 1] === quote) {
            value += quote
            index += 2
            continue
          }
          closed = true
          index += 1
          break
        }
        value += current
        index += 1
      }
      if (!closed) throw new FormulaError('syntax', 'Unterminated text literal', start)
      tokens.push({ kind: 'string', value, pos: start })
      continue
    }
    if (IDENTIFIER_START.test(ch)) {
      const start = index
      while (index < input.length && IDENTIFIER_PART.test(input[index])) index += 1
      tokens.push({ kind: 'word', value: input.slice(start, index), pos: start })
      continue
    }
    const op = OPERATORS.find((candidate) => input.startsWith(candidate, index))
    if (!op) throw new FormulaError('syntax', `Unexpected character '${ch}'`, index)
    tokens.push({ kind: 'op', value: op, pos: index })
    index += op.length
  }
  return tokens
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

const KEYWORDS = new Set(['and', 'or', 'not', 'true', 'false', 'null'])

export function parseFormula(input: string): FormulaNode {
  const text = typeof input === 'string' ? input.trim() : ''
  if (!text) throw new FormulaError('empty', 'Formula is empty')
  if (text.length > FORMULA_MAX_LENGTH) throw new FormulaError('too_long', `Formula is longer than ${FORMULA_MAX_LENGTH} characters`)
  const tokens = tokenize(text)
  let cursor = 0
  let nodes = 0

  const peek = () => tokens[cursor]
  const isOp = (value: string) => {
    const token = peek()
    return token?.kind === 'op' && token.value === value
  }
  const isWord = (value: string) => {
    const token = peek()
    return token?.kind === 'word' && token.value.toLowerCase() === value
  }
  const count = <T extends FormulaNode>(node: T): T => {
    nodes += 1
    if (nodes > FORMULA_MAX_NODES) throw new FormulaError('too_complex', 'Formula is too complex', node.pos)
    return node
  }
  const guardDepth = (depth: number, pos: number) => {
    if (depth > FORMULA_MAX_DEPTH) throw new FormulaError('too_complex', 'Formula nests too deeply', pos)
  }
  const expectOp = (value: string) => {
    const token = peek()
    if (!token) throw new FormulaError('syntax', `Expected '${value}' but the formula ended`, text.length)
    if (token.kind !== 'op' || token.value !== value) throw new FormulaError('syntax', `Expected '${value}'`, token.pos)
    cursor += 1
  }

  const parseOr = (depth: number): FormulaNode => {
    let left = parseAnd(depth)
    while (isWord('or')) {
      const pos = peek()!.pos
      cursor += 1
      left = count({ type: 'logic', op: 'or', left, right: parseAnd(depth), pos })
    }
    return left
  }
  const parseAnd = (depth: number): FormulaNode => {
    let left = parseNot(depth)
    while (isWord('and')) {
      const pos = peek()!.pos
      cursor += 1
      left = count({ type: 'logic', op: 'and', left, right: parseNot(depth), pos })
    }
    return left
  }
  const parseNot = (depth: number): FormulaNode => {
    if (isWord('not')) {
      const pos = peek()!.pos
      cursor += 1
      guardDepth(depth + 1, pos)
      return count({ type: 'not', operand: parseNot(depth + 1), pos })
    }
    return parseCompare(depth)
  }
  const parseCompare = (depth: number): FormulaNode => {
    const left = parseSum(depth)
    const token = peek()
    if (token?.kind === 'op' && ['=', '==', '!=', '<>', '<', '<=', '>', '>='].includes(token.value)) {
      cursor += 1
      const op: ComparisonOp = token.value === '==' ? '=' : token.value === '<>' ? '!=' : (token.value as ComparisonOp)
      return count({ type: 'compare', op, left, right: parseSum(depth), pos: token.pos })
    }
    return left
  }
  const parseSum = (depth: number): FormulaNode => {
    let left = parseProduct(depth)
    while (isOp('+') || isOp('-')) {
      const token = peek()!
      cursor += 1
      left = count({ type: 'arith', op: token.value as ArithmeticOp, left, right: parseProduct(depth), pos: token.pos })
    }
    return left
  }
  const parseProduct = (depth: number): FormulaNode => {
    let left = parseUnary(depth)
    while (isOp('*') || isOp('/')) {
      const token = peek()!
      cursor += 1
      left = count({ type: 'arith', op: token.value as ArithmeticOp, left, right: parseUnary(depth), pos: token.pos })
    }
    return left
  }
  const parseUnary = (depth: number): FormulaNode => {
    if (isOp('-')) {
      const pos = peek()!.pos
      cursor += 1
      guardDepth(depth + 1, pos)
      return count({ type: 'neg', operand: parseUnary(depth + 1), pos })
    }
    return parsePrimary(depth)
  }
  const parsePrimary = (depth: number): FormulaNode => {
    const token = peek()
    if (!token) throw new FormulaError('syntax', 'The formula ends unexpectedly', text.length)
    if (token.kind === 'number') {
      cursor += 1
      return count({ type: 'number', value: token.value, pos: token.pos })
    }
    if (token.kind === 'string') {
      cursor += 1
      return count({ type: 'string', value: token.value, pos: token.pos })
    }
    if (token.kind === 'op' && token.value === '(') {
      guardDepth(depth + 1, token.pos)
      cursor += 1
      const inner = parseOr(depth + 1)
      expectOp(')')
      return inner
    }
    if (token.kind === 'word') {
      cursor += 1
      const lower = token.value.toLowerCase()
      if (lower === 'true' || lower === 'false') return count({ type: 'boolean', value: lower === 'true', pos: token.pos })
      if (lower === 'null') return count({ type: 'null', pos: token.pos })
      if (KEYWORDS.has(lower)) throw new FormulaError('syntax', `Unexpected '${token.value}'`, token.pos)
      if (isOp('(')) {
        const fn = token.value.toUpperCase()
        if (!(FORMULA_FUNCTIONS as readonly string[]).includes(fn)) {
          throw new FormulaError('unknown_function', `Unknown function '${token.value}'`, token.pos, token.value)
        }
        guardDepth(depth + 1, token.pos)
        cursor += 1
        const args: FormulaNode[] = []
        if (!isOp(')')) {
          args.push(parseOr(depth + 1))
          while (isOp(',')) {
            cursor += 1
            args.push(parseOr(depth + 1))
          }
        }
        expectOp(')')
        return count({ type: 'call', fn: fn as FormulaFunction, args, pos: token.pos })
      }
      return count({ type: 'ident', name: token.value, pos: token.pos })
    }
    throw new FormulaError('syntax', `Unexpected '${token.value}'`, token.pos)
  }

  const tree = parseOr(0)
  const rest = peek()
  if (rest) throw new FormulaError('syntax', `Unexpected '${String(rest.value)}'`, rest.pos)
  return tree
}

/** Identifiers a formula references (dataset fields or measure aliases). */
export function formulaIdentifiers(node: FormulaNode, into: Set<string> = new Set()): Set<string> {
  switch (node.type) {
    case 'ident':
      into.add(node.name)
      break
    case 'neg':
    case 'not':
      formulaIdentifiers(node.operand, into)
      break
    case 'arith':
    case 'compare':
    case 'logic':
      formulaIdentifiers(node.left, into)
      formulaIdentifiers(node.right, into)
      break
    case 'call':
      node.args.forEach((arg, index) => {
        if (node.fn === 'DATE_DIFF' && index === 0) return
        formulaIdentifiers(arg, into)
      })
      break
    default:
      break
  }
  return into
}

// ---------------------------------------------------------------------------
// Type checking
// ---------------------------------------------------------------------------

export type IdentifierResolver = (name: string) => FormulaValueType | null

function unify(a: FormulaValueType, b: FormulaValueType, pos: number): FormulaValueType {
  if (a === 'null') return b
  if (b === 'null') return a
  if (a !== b) throw new FormulaError('type_mismatch', `Cannot combine ${a} and ${b}`, pos)
  return a
}

function expectType(actual: FormulaValueType, expected: FormulaValueType, pos: number, what: string): void {
  if (actual === 'null' || actual === expected) return
  throw new FormulaError('type_mismatch', `${what} expects ${expected}, got ${actual}`, pos)
}

export type CheckOptions = {
  /** `summary` formulas run after aggregation: no `TODAY()` / `DATE_DIFF` over row dates is meaningful there. */
  scope?: 'row' | 'summary'
}

export function checkFormula(node: FormulaNode, resolve: IdentifierResolver, options: CheckOptions = {}): FormulaValueType {
  const visit = (current: FormulaNode): FormulaValueType => {
    switch (current.type) {
      case 'number':
        return 'number'
      case 'string':
        return 'text'
      case 'boolean':
        return 'boolean'
      case 'null':
        return 'null'
      case 'ident': {
        const type = resolve(current.name)
        if (!type) throw new FormulaError('unknown_identifier', `Unknown field '${current.name}'`, current.pos, current.name)
        return type
      }
      case 'neg':
        expectType(visit(current.operand), 'number', current.pos, 'Minus')
        return 'number'
      case 'not':
        expectType(visit(current.operand), 'boolean', current.pos, 'NOT')
        return 'boolean'
      case 'arith':
        expectType(visit(current.left), 'number', current.pos, `'${current.op}'`)
        expectType(visit(current.right), 'number', current.pos, `'${current.op}'`)
        return 'number'
      case 'compare': {
        const left = visit(current.left)
        const right = visit(current.right)
        if (left === 'boolean' || right === 'boolean') {
          if (current.op !== '=' && current.op !== '!=') throw new FormulaError('type_mismatch', 'Booleans support = and != only', current.pos)
        }
        unify(left, right, current.pos)
        return 'boolean'
      }
      case 'logic':
        expectType(visit(current.left), 'boolean', current.pos, current.op.toUpperCase())
        expectType(visit(current.right), 'boolean', current.pos, current.op.toUpperCase())
        return 'boolean'
      case 'call':
        return checkCall(current, visit, options)
    }
  }
  return visit(node)
}

function checkCall(
  node: Extract<FormulaNode, { type: 'call' }>,
  visit: (node: FormulaNode) => FormulaValueType,
  options: CheckOptions,
): FormulaValueType {
  const arity = (min: number, max: number) => {
    if (node.args.length < min || node.args.length > max) {
      throw new FormulaError('arity', `${node.fn} takes ${min === max ? min : `${min}-${max}`} arguments`, node.pos)
    }
  }
  switch (node.fn) {
    case 'IF': {
      arity(3, 3)
      expectType(visit(node.args[0]), 'boolean', node.pos, 'IF condition')
      return unify(visit(node.args[1]), visit(node.args[2]), node.pos)
    }
    case 'ROUND': {
      arity(1, 2)
      expectType(visit(node.args[0]), 'number', node.pos, 'ROUND')
      const digits = node.args[1]
      if (digits && (digits.type !== 'number' || !Number.isInteger(digits.value) || digits.value < 0 || digits.value > 10)) {
        throw new FormulaError('type_mismatch', 'ROUND digits must be a whole number from 0 to 10', digits.pos)
      }
      return 'number'
    }
    case 'ABS':
      arity(1, 1)
      expectType(visit(node.args[0]), 'number', node.pos, 'ABS')
      return 'number'
    case 'COALESCE': {
      arity(1, 10)
      let type: FormulaValueType = 'null'
      for (const arg of node.args) type = unify(type, visit(arg), arg.pos)
      return type
    }
    case 'DATE_DIFF': {
      arity(3, 3)
      const unit = node.args[0]
      if (!isDateDiffUnitNode(unit)) {
        throw new FormulaError('type_mismatch', `DATE_DIFF unit must be one of ${DATE_DIFF_UNITS.join(', ')}`, unit.pos)
      }
      expectType(visit(node.args[1]), 'date', node.pos, 'DATE_DIFF')
      expectType(visit(node.args[2]), 'date', node.pos, 'DATE_DIFF')
      return 'number'
    }
    case 'TODAY':
      arity(0, 0)
      if (options.scope === 'summary') throw new FormulaError('not_allowed', 'TODAY() is not available in summary formulas', node.pos)
      return 'date'
  }
}

function isDateDiffUnitNode(node: FormulaNode): boolean {
  const value = node.type === 'string' ? node.value : node.type === 'ident' ? node.name : null
  return value !== null && (DATE_DIFF_UNITS as readonly string[]).includes(value.toLowerCase())
}

/** The DATE_DIFF unit of a checked call (string literal or bare word). */
export function dateDiffUnit(node: FormulaNode): DateDiffUnit {
  const value = node.type === 'string' ? node.value : node.type === 'ident' ? node.name : ''
  const unit = value.toLowerCase()
  if (!(DATE_DIFF_UNITS as readonly string[]).includes(unit)) throw new FormulaError('type_mismatch', 'Invalid DATE_DIFF unit', node.pos)
  return unit as DateDiffUnit
}

/** Value type a formula `kind` must produce. */
export function formulaKindType(kind: FormulaKind): FormulaValueType {
  switch (kind) {
    case 'number':
    case 'money':
    case 'percent':
      return 'number'
    case 'date':
      return 'date'
    case 'text':
      return 'text'
  }
}

/** Formula value type of a dataset field (`null` = not usable in formulas). */
export function fieldFormulaType(field: DatasetField): FormulaValueType | null {
  if (field.kind === 'json') return null
  if (field.kind === 'custom_field' && 'customField' in field) {
    switch (field.customField.valueKind) {
      case 'integer':
      case 'float':
        return 'number'
      case 'date':
      case 'datetime':
        return 'date'
      case 'boolean':
        return 'boolean'
      case 'json':
        return null
      default:
        return 'text'
    }
  }
  switch (field.kind) {
    case 'integer':
    case 'float':
    case 'money':
      return 'number'
    case 'date':
    case 'datetime':
      return 'date'
    case 'boolean':
      return 'boolean'
    default:
      return 'text'
  }
}

/**
 * Identifier resolver over a dataset: own fields, `cf:` fields and
 * `<joinId>.<field>` of many-to-one joins (when the joined dataset is given).
 * Encrypted fields are rejected: SQL would compute over ciphertext.
 */
export function datasetIdentifierResolver(
  dataset: Dataset,
  joinedDatasets: Readonly<Record<string, Dataset>> = {},
): IdentifierResolver {
  return (name) => {
    const own = dataset.fields.find((field) => field.key === name)
    if (own) {
      if (own.encrypted === true) throw new FormulaError('not_allowed', `Encrypted field '${name}' cannot be used in a formula`, undefined, name)
      return fieldFormulaType(own)
    }
    const dot = name.indexOf('.')
    if (dot <= 0) return null
    const join = dataset.joins?.find((entry) => entry.id === name.slice(0, dot))
    if (!join || join.cardinality !== 'many-to-one') return null
    const target = joinedDatasets[join.dataset]?.fields.find((field) => field.key === name.slice(dot + 1))
    if (!target) return null
    if (target.encrypted === true) throw new FormulaError('not_allowed', `Encrypted field '${name}' cannot be used in a formula`, undefined, name)
    return fieldFormulaType(target)
  }
}

/** Parse + type-check a formula against its declared kind; returns the AST. */
export function validateFormula(
  expr: string,
  kind: FormulaKind,
  resolve: IdentifierResolver,
  options: CheckOptions = {},
): { ast: FormulaNode; type: FormulaValueType } {
  const ast = parseFormula(expr)
  const type = checkFormula(ast, resolve, options)
  const expected = formulaKindType(kind)
  if (type !== 'null' && type !== expected) {
    throw new FormulaError('type_mismatch', `The formula produces ${type} but its type is ${kind}`)
  }
  return { ast, type }
}

// ---------------------------------------------------------------------------
// JS evaluation (summary formulas)
// ---------------------------------------------------------------------------

export type FormulaScalar = number | string | boolean | null

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function toTime(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const time = value instanceof Date ? value.getTime() : new Date(String(value)).getTime()
  return Number.isFinite(time) ? time : null
}

function compareScalars(op: ComparisonOp, left: FormulaScalar, right: FormulaScalar): boolean | null {
  if (left === null || right === null) return null
  let cmp: number
  if (typeof left === 'number' && typeof right === 'number') cmp = left === right ? 0 : left < right ? -1 : 1
  else {
    const a = String(left)
    const b = String(right)
    cmp = a === b ? 0 : a < b ? -1 : 1
  }
  switch (op) {
    case '=':
      return cmp === 0
    case '!=':
      return cmp !== 0
    case '<':
      return cmp < 0
    case '<=':
      return cmp <= 0
    case '>':
      return cmp > 0
    case '>=':
      return cmp >= 0
  }
}

function monthsBetween(from: Date, to: Date): number {
  let months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth())
  const fromRest = from.getUTCDate() * 86_400_000 + (from.getTime() % 86_400_000)
  const toRest = to.getUTCDate() * 86_400_000 + (to.getTime() % 86_400_000)
  if (months > 0 && toRest < fromRest) months -= 1
  if (months < 0 && toRest > fromRest) months += 1
  return months
}

/** Evaluate a checked formula over `values` (null-propagating; division by zero is `null`). */
export function evaluateFormula(node: FormulaNode, values: Readonly<Record<string, unknown>>, now: Date = new Date()): FormulaScalar {
  const visit = (current: FormulaNode): FormulaScalar => {
    switch (current.type) {
      case 'number':
        return current.value
      case 'string':
        return current.value
      case 'boolean':
        return current.value
      case 'null':
        return null
      case 'ident': {
        const raw = values[current.name]
        if (raw === null || raw === undefined) return null
        if (typeof raw === 'boolean' || typeof raw === 'number') return typeof raw === 'number' && !Number.isFinite(raw) ? null : raw
        if (typeof raw === 'string' && /^\s*-?\d+(\.\d+)?(e[-+]?\d+)?\s*$/i.test(raw)) return Number(raw)
        return raw instanceof Date ? raw.toISOString() : String(raw)
      }
      case 'neg': {
        const value = toNumber(visit(current.operand))
        return value === null ? null : -value
      }
      case 'not': {
        const value = visit(current.operand)
        return value === null ? null : !value
      }
      case 'arith': {
        const left = toNumber(visit(current.left))
        const right = toNumber(visit(current.right))
        if (left === null || right === null) return null
        switch (current.op) {
          case '+':
            return left + right
          case '-':
            return left - right
          case '*':
            return left * right
          case '/':
            return right === 0 ? null : left / right
        }
        return null
      }
      case 'compare':
        return compareScalars(current.op, visit(current.left), visit(current.right))
      case 'logic': {
        const left = visit(current.left)
        if (current.op === 'and' && left === false) return false
        if (current.op === 'or' && left === true) return true
        const right = visit(current.right)
        if (current.op === 'and') return left === null || right === null ? (right === false ? false : null) : Boolean(left && right)
        return left === null || right === null ? (right === true ? true : null) : Boolean(left || right)
      }
      case 'call':
        return evaluateCall(current, visit, now)
    }
  }
  return visit(node)
}

function evaluateCall(
  node: Extract<FormulaNode, { type: 'call' }>,
  visit: (node: FormulaNode) => FormulaScalar,
  now: Date,
): FormulaScalar {
  switch (node.fn) {
    case 'IF':
      return visit(node.args[0]) === true ? visit(node.args[1]) : visit(node.args[2])
    case 'ROUND': {
      const value = toNumber(visit(node.args[0]))
      if (value === null) return null
      const digits = node.args[1] && node.args[1].type === 'number' ? node.args[1].value : 0
      const factor = 10 ** digits
      return Math.sign(value) * Math.round(Math.abs(value) * factor) / factor
    }
    case 'ABS': {
      const value = toNumber(visit(node.args[0]))
      return value === null ? null : Math.abs(value)
    }
    case 'COALESCE':
      for (const arg of node.args) {
        const value = visit(arg)
        if (value !== null) return value
      }
      return null
    case 'DATE_DIFF': {
      const unit = dateDiffUnit(node.args[0])
      const from = toTime(visit(node.args[1]))
      const to = toTime(visit(node.args[2]))
      if (from === null || to === null) return null
      const diff = to - from
      switch (unit) {
        case 'hour':
          return Math.trunc(diff / 3_600_000)
        case 'day':
          return Math.trunc(diff / 86_400_000)
        case 'week':
          return Math.trunc(diff / 604_800_000)
        case 'month':
          return monthsBetween(new Date(from), new Date(to))
        case 'quarter':
          return Math.trunc(monthsBetween(new Date(from), new Date(to)) / 3)
        case 'year':
          return Math.trunc(monthsBetween(new Date(from), new Date(to)) / 12)
      }
      return null
    }
    case 'TODAY':
      return now.toISOString().slice(0, 10)
  }
}
