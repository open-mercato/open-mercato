import { sql, type RawBuilder, type SqlBool } from 'kysely'
import type { RowAccessDecision, RowAccessTerm, RowAccessValue } from './types'

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

export class InvalidAccessIdentifierError extends Error {
  readonly identifier: string

  constructor(identifier: string) {
    super(`[internal] invalid access term identifier: ${JSON.stringify(identifier)}`)
    this.name = 'InvalidAccessIdentifierError'
    this.identifier = identifier
  }
}

export function assertAccessIdentifier(identifier: string): string {
  if (typeof identifier !== 'string' || !IDENTIFIER_PATTERN.test(identifier)) {
    throw new InvalidAccessIdentifierError(String(identifier))
  }
  return identifier
}

function assertAccessTableName(table: string): string {
  if (typeof table !== 'string') throw new InvalidAccessIdentifierError(String(table))
  const segments = table.split('.')
  if (segments.length > 2) throw new InvalidAccessIdentifierError(table)
  segments.forEach((segment) => {
    if (!IDENTIFIER_PATTERN.test(segment)) throw new InvalidAccessIdentifierError(table)
  })
  return table
}

function assertAccessValue(value: RowAccessValue): RowAccessValue {
  const valueType = typeof value
  if (valueType === 'string' || valueType === 'boolean') return value
  if (valueType === 'number' && Number.isFinite(value)) return value
  throw new Error('[internal] invalid access term value')
}

export type RowAccessSqlOptions = {
  alias: string
}

type CompileState = {
  nextAlias: number
}

const TRUE_PREDICATE = (): RawBuilder<SqlBool> => sql<SqlBool>`true`
const FALSE_PREDICATE = (): RawBuilder<SqlBool> => sql<SqlBool>`false`

function columnRef(alias: string, column: string): RawBuilder<unknown> {
  return sql.ref(`${alias}.${assertAccessIdentifier(column)}`)
}

function joinPredicates(
  predicates: RawBuilder<SqlBool>[],
  separator: 'and' | 'or',
): RawBuilder<SqlBool> {
  if (predicates.length === 0) return separator === 'and' ? TRUE_PREDICATE() : FALSE_PREDICATE()
  if (predicates.length === 1) return predicates[0]
  const glue = separator === 'and' ? sql` and ` : sql` or `
  return sql<SqlBool>`(${sql.join(predicates, glue)})`
}

function compileTerm(term: RowAccessTerm, alias: string, state: CompileState): RawBuilder<SqlBool> {
  switch (term.op) {
    case 'eq':
      return sql<SqlBool>`${columnRef(alias, term.column)} = ${assertAccessValue(term.value)}`
    case 'in': {
      if (!Array.isArray(term.values) || term.values.length === 0) {
        assertAccessIdentifier(term.column)
        return FALSE_PREDICATE()
      }
      const values = term.values.map((value) => sql`${assertAccessValue(value)}`)
      return sql<SqlBool>`${columnRef(alias, term.column)} in (${sql.join(values, sql`, `)})`
    }
    case 'isNull':
      return term.negate
        ? sql<SqlBool>`${columnRef(alias, term.column)} is not null`
        : sql<SqlBool>`${columnRef(alias, term.column)} is null`
    case 'and':
      return joinPredicates(term.terms.map((child) => compileTerm(child, alias, state)), 'and')
    case 'or':
      return joinPredicates(term.terms.map((child) => compileTerm(child, alias, state)), 'or')
    case 'exists': {
      const table = assertAccessTableName(term.table)
      const subAlias = `__ra_${state.nextAlias}`
      state.nextAlias += 1
      const correlation = sql<SqlBool>`${columnRef(subAlias, term.joinColumn)} = ${columnRef(alias, term.parentColumn ?? 'id')}`
      const nested = term.where.map((child) => compileTerm(child, subAlias, state))
      const where = nested.length > 0 ? sql.join([correlation, ...nested], sql` and `) : correlation
      return sql<SqlBool>`exists (select 1 from ${sql.table(table)} as ${sql.id(subAlias)} where ${where})`
    }
    case 'not':
      return sql<SqlBool>`not (${compileTerm(term.term, alias, state)})`
    default: {
      const unknownTerm: never = term
      throw new Error(`[internal] unsupported access term: ${JSON.stringify(unknownTerm)}`)
    }
  }
}

export function compileRowAccessTermSql(term: RowAccessTerm, options: RowAccessSqlOptions): RawBuilder<SqlBool> {
  return compileTerm(term, assertAccessIdentifier(options.alias), { nextAlias: 0 })
}

export function compileRowAccessTermsSql(terms: RowAccessTerm[], options: RowAccessSqlOptions): RawBuilder<SqlBool> {
  if (terms.length === 0) return compileRowAccessTermSql({ op: 'or', terms: [] }, options)
  return compileRowAccessTermSql({ op: 'and', terms }, options)
}

export function compileRowAccessDecisionSql(
  decision: RowAccessDecision,
  options: RowAccessSqlOptions,
): RawBuilder<SqlBool> | null {
  if (decision.kind === 'unrestricted') return null
  if (decision.kind === 'deny') return FALSE_PREDICATE()
  return compileRowAccessTermsSql(decision.terms, options)
}

export const CONTRIBUTED_ROW_ACCESS_FINGERPRINT_PREFIX = 'contributed:'

export function rowAccessTermsFingerprint(terms: RowAccessTerm[]): string {
  return `${CONTRIBUTED_ROW_ACCESS_FINGERPRINT_PREFIX}${JSON.stringify(terms)}`
}

/**
 * ANDs extra terms (for example the ones a CRUD `before` interceptor contributed) into a row
 * access decision. It only narrows: `deny` and a `terms` decision with no terms (match none)
 * are returned unchanged, a missing or `unrestricted` decision becomes a `terms` decision of
 * the extra terms alone, and an empty or missing `extraTerms` returns `decision` unchanged.
 * The fingerprint changes with the extra terms so list cache keys vary with them.
 */
export function narrowRowAccessDecision(
  decision: RowAccessDecision | null,
  extraTerms: RowAccessTerm[] | null | undefined,
): RowAccessDecision | null {
  if (!extraTerms || extraTerms.length === 0) return decision
  const contributed = rowAccessTermsFingerprint(extraTerms)
  if (!decision || decision.kind === 'unrestricted') {
    return { kind: 'terms', terms: [...extraTerms], fingerprint: contributed }
  }
  if (decision.kind === 'deny' || decision.terms.length === 0) return decision
  return {
    kind: 'terms',
    terms: [...decision.terms, ...extraTerms],
    fingerprint: `${decision.fingerprint}|${contributed}`,
  }
}

export function rowAccessTermHasExists(term: RowAccessTerm): boolean {
  if (term.op === 'exists') return true
  if (term.op === 'and' || term.op === 'or') return term.terms.some(rowAccessTermHasExists)
  if (term.op === 'not') return rowAccessTermHasExists(term.term)
  return false
}

export type RowAccessFilterQuery = Record<string, unknown>

export type RowAccessFilterOptions = {
  resolveProperty?: (column: string) => string | null | undefined
  primaryKey?: string
}

const NO_PROPERTY = Symbol('no-property')

function isMatchNothing(query: RowAccessFilterQuery, primaryKey: string): boolean {
  const keys = Object.keys(query)
  if (keys.length !== 1 || keys[0] !== primaryKey) return false
  const condition = query[primaryKey]
  if (!condition || typeof condition !== 'object') return false
  const inValues = (condition as Record<string, unknown>).$in
  return Object.keys(condition).length === 1 && Array.isArray(inValues) && inValues.length === 0
}

function compileFilterTerm(
  term: RowAccessTerm,
  options: Required<RowAccessFilterOptions>,
): RowAccessFilterQuery | typeof NO_PROPERTY {
  const property = (column: string): string | typeof NO_PROPERTY => {
    const resolved = options.resolveProperty(assertAccessIdentifier(column))
    return typeof resolved === 'string' && resolved.length > 0 ? resolved : NO_PROPERTY
  }
  const matchNothing = (): RowAccessFilterQuery => ({ [options.primaryKey]: { $in: [] } })
  switch (term.op) {
    case 'eq': {
      const key = property(term.column)
      if (key === NO_PROPERTY) return NO_PROPERTY
      return { [key]: assertAccessValue(term.value) }
    }
    case 'in': {
      const key = property(term.column)
      if (key === NO_PROPERTY) return NO_PROPERTY
      if (term.values.length === 0) return matchNothing()
      return { [key]: { $in: term.values.map(assertAccessValue) } }
    }
    case 'isNull': {
      const key = property(term.column)
      if (key === NO_PROPERTY) return NO_PROPERTY
      return { [key]: term.negate ? { $ne: null } : null }
    }
    case 'and':
    case 'or': {
      const children: RowAccessFilterQuery[] = []
      for (const child of term.terms) {
        const compiled = compileFilterTerm(child, options)
        if (compiled === NO_PROPERTY) return NO_PROPERTY
        children.push(compiled)
      }
      if (children.length === 0) return term.op === 'and' ? {} : matchNothing()
      if (children.length === 1) return children[0]
      return term.op === 'and' ? { $and: children } : { $or: children }
    }
    case 'exists':
      return NO_PROPERTY
    case 'not': {
      const compiled = compileFilterTerm(term.term, options)
      if (compiled === NO_PROPERTY) return NO_PROPERTY
      if (Object.keys(compiled).length === 0) return matchNothing()
      if (isMatchNothing(compiled, options.primaryKey)) return {}
      return { $not: compiled }
    }
    default: {
      const unknownTerm: never = term
      throw new Error(`[internal] unsupported access term: ${JSON.stringify(unknownTerm)}`)
    }
  }
}

export function compileRowAccessTermsFilter(
  terms: RowAccessTerm[],
  options: RowAccessFilterOptions = {},
): RowAccessFilterQuery | null {
  const resolved: Required<RowAccessFilterOptions> = {
    resolveProperty: options.resolveProperty ?? ((column) => column),
    primaryKey: options.primaryKey ?? 'id',
  }
  const compiled = compileFilterTerm({ op: terms.length === 0 ? 'or' : 'and', terms }, resolved)
  return compiled === NO_PROPERTY ? null : compiled
}
