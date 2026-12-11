import { createHash } from 'node:crypto'
import {
  assertAccessIdentifier,
  InvalidAccessIdentifierError,
  type RowAccessDecision,
  type RowAccessTerm,
} from '@open-mercato/shared/lib/access'
import type { AccessScopeRestrictionBinding } from './declarations'
import type { AccessScopeEntityBindings } from './registry'
import { compareCodeUnits, type OrganizationScope, type RestrictionScope } from './resolution'

export type RowAccessScope = {
  organizations: OrganizationScope
  restrictions: RestrictionScope
}

export type RowAccessDecisionContext = {
  scope: RowAccessScope | null
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null
  tableOf: (entityId: string) => string | null
}

type TermsResult =
  | { kind: 'deny'; reason: string }
  | { kind: 'terms'; terms: RowAccessTerm[] }

const UNRESTRICTED: RowAccessDecision = { kind: 'unrestricted' }

export const ROW_ACCESS_DENY_REASONS = {
  noOrganizations: 'access_scopes.no_organizations',
  emptyRestriction: 'access_scopes.empty_restriction',
  unresolvedTable: 'access_scopes.unresolved_table',
  invalidBinding: 'access_scopes.invalid_binding',
  invalidIdentifier: 'access_scopes.invalid_identifier',
  parentCycle: 'access_scopes.parent_cycle',
} as const

export function isEntityRowGoverned(bindings: AccessScopeEntityBindings | null): boolean {
  return !!bindings && (bindings.restrictions.length > 0 || bindings.parent !== null)
}

function deny(reason: string): TermsResult {
  return { kind: 'deny', reason }
}

function restrictionValueTerm(column: string, values: string[], nullPolicy: AccessScopeRestrictionBinding['nullPolicy']): RowAccessTerm {
  const inTerm: RowAccessTerm = { op: 'in', column: assertAccessIdentifier(column), values }
  if (nullPolicy !== 'allow') return inTerm
  return { op: 'or', terms: [inTerm, { op: 'isNull', column }] }
}

function compareRestrictionBindings(left: AccessScopeRestrictionBinding, right: AccessScopeRestrictionBinding): number {
  return compareCodeUnits(left.dimension, right.dimension)
    || compareCodeUnits(left.column ?? '', right.column ?? '')
    || compareCodeUnits(left.via?.extensionEntityId ?? '', right.via?.extensionEntityId ?? '')
    || compareCodeUnits(left.via?.field ?? '', right.via?.field ?? '')
}

function restrictionTerm(
  binding: AccessScopeRestrictionBinding,
  values: string[],
  context: RowAccessDecisionContext,
): RowAccessTerm | TermsResult {
  if (binding.column) return restrictionValueTerm(binding.column, values, binding.nullPolicy)
  if (!binding.via) return deny(ROW_ACCESS_DENY_REASONS.invalidBinding)
  const table = context.tableOf(binding.via.extensionEntityId)
  if (!table) return deny(ROW_ACCESS_DENY_REASONS.unresolvedTable)
  const joinColumn = assertAccessIdentifier(binding.via.joinOn)
  const matching: RowAccessTerm = {
    op: 'exists',
    table,
    joinColumn,
    parentColumn: 'id',
    where: [restrictionValueTerm(binding.via.field, values, binding.nullPolicy)],
  }
  if (binding.nullPolicy !== 'allow') return matching
  return {
    op: 'or',
    terms: [matching, { op: 'not', term: { op: 'exists', table, joinColumn, parentColumn: 'id', where: [] } }],
  }
}

function isTermsResult(value: RowAccessTerm | TermsResult): value is TermsResult {
  return 'kind' in value
}

function buildEntityTerms(
  entityId: string,
  scope: RowAccessScope,
  context: RowAccessDecisionContext,
  visiting: ReadonlySet<string>,
): TermsResult {
  if (visiting.has(entityId)) return deny(ROW_ACCESS_DENY_REASONS.parentCycle)
  const bindings = context.bindingsOf(entityId)
  if (!bindings) return { kind: 'terms', terms: [] }
  const terms: RowAccessTerm[] = []
  const restrictions = [...bindings.restrictions].sort(compareRestrictionBindings)
  for (const binding of restrictions) {
    const resolved = scope.restrictions[binding.dimension]
    if (resolved === undefined) continue
    const values = Array.from(new Set(resolved)).sort(compareCodeUnits)
    if (values.length === 0) return deny(ROW_ACCESS_DENY_REASONS.emptyRestriction)
    const term = restrictionTerm(binding, values, context)
    if (isTermsResult(term)) return term
    terms.push(term)
  }
  const parent = bindings.parent
  if (parent) {
    const parentTerms = buildEntityTerms(parent.parent.entityId, scope, context, new Set([...visiting, entityId]))
    if (parentTerms.kind === 'deny') return parentTerms
    if (parentTerms.terms.length > 0) {
      const table = context.tableOf(parent.parent.entityId)
      if (!table) return deny(ROW_ACCESS_DENY_REASONS.unresolvedTable)
      const parentColumn = assertAccessIdentifier(parent.parent.column)
      terms.push({
        op: 'or',
        terms: [
          { op: 'isNull', column: parentColumn },
          { op: 'exists', table, joinColumn: 'id', parentColumn, where: parentTerms.terms },
        ],
      })
    }
  }
  return { kind: 'terms', terms }
}

export function rowAccessFingerprint(entityId: string, terms: readonly RowAccessTerm[]): string {
  const digest = createHash('sha256').update(JSON.stringify([entityId, terms])).digest('hex').slice(0, 32)
  return `access_scopes:v1:${digest}`
}

export function buildRowAccessDecision(entityId: string, context: RowAccessDecisionContext): RowAccessDecision {
  const scope = context.scope
  if (!scope) return UNRESTRICTED
  if (!isEntityRowGoverned(context.bindingsOf(entityId))) return UNRESTRICTED
  if (scope.organizations !== null && scope.organizations.length === 0) {
    return { kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.noOrganizations }
  }
  let result: TermsResult
  try {
    result = buildEntityTerms(entityId, scope, context, new Set())
  } catch (error) {
    if (error instanceof InvalidAccessIdentifierError) {
      return { kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.invalidIdentifier }
    }
    throw error
  }
  if (result.kind === 'deny') return result
  if (result.terms.length === 0) return UNRESTRICTED
  return { kind: 'terms', terms: result.terms, fingerprint: rowAccessFingerprint(entityId, result.terms) }
}
