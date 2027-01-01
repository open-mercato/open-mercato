import { createHash } from 'node:crypto'
import {
  assertAccessIdentifier,
  InvalidAccessIdentifierError,
  type RowAccessDecision,
  type RowAccessTerm,
} from '@open-mercato/shared/lib/access'
import type { AccessScopeRelationshipBinding, AccessScopeRestrictionBinding } from './declarations'
import type { AccessScopeEntityBindings } from './registry'
import { DEFAULT_REPORTING_DEPTH_CAP, depthCapValues } from './reportingHierarchy'
import { compareCodeUnits, type OrganizationScope, type RestrictionScope } from './resolution'

export type RowAccessScope = {
  organizations: OrganizationScope
  restrictions: RestrictionScope
}

export type RelationshipAccess = {
  userId: string | null
  tenantId: string
  team: boolean
  subordinates: boolean
  broadOrganizationIds: readonly string[]
  hierarchy?: RelationshipHierarchyReach
  shares?: RelationshipShareAccess | null
}

export type RelationshipShareAccess = 'read' | 'edit'

export type RelationshipHierarchyReach = {
  depthCap: number
  cappedDescendantIds: readonly string[] | null
}

export type RowAccessDecisionContext = {
  scope: RowAccessScope | null
  /**
   * Scope of an entity's own declared record features, when the calling route does not require them.
   * Its companies become an `organization_id` term, because the engines only scope by the route's features.
   */
  recordScopeOf?: (entityId: string) => RowAccessScope | null
  tenantId?: string | null
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null
  tableOf: (entityId: string) => string | null
  tableHasColumn?: (table: string, column: string) => boolean
  relationshipOf?: (entityId: string) => RelationshipAccess | null
}

export const STAFF_TEAM_MEMBER_ENTITY_ID = 'staff:staff_team_member'
export const RECORD_ASSIGNMENT_ENTITY_ID = 'access_scopes:access_scope_record_assignment'
export const REPORTING_CLOSURE_ENTITY_ID = 'access_scopes:access_scope_reporting_closure'
export const RECORD_SHARE_ENTITY_ID = 'access_scopes:access_scope_record_share'
export const USER_ROLE_ENTITY_ID = 'auth:user_role'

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
  return !!bindings && (bindings.restrictions.length > 0 || bindings.parent !== null || bindings.relationship !== null)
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
  const baseWhere: RowAccessTerm[] = []
  if (context.tenantId && (!context.tableHasColumn || context.tableHasColumn(table, 'tenant_id'))) {
    baseWhere.push({ op: 'eq', column: 'tenant_id', value: context.tenantId })
  }
  if (context.tableHasColumn?.(table, 'deleted_at')) {
    baseWhere.push({ op: 'isNull', column: 'deleted_at' })
  }
  const matching: RowAccessTerm = {
    op: 'exists',
    table,
    joinColumn,
    parentColumn: 'id',
    where: [...baseWhere, restrictionValueTerm(binding.via.field, values, binding.nullPolicy)],
  }
  if (binding.nullPolicy !== 'allow') return matching
  return {
    op: 'or',
    terms: [matching, { op: 'not', term: { op: 'exists', table, joinColumn, parentColumn: 'id', where: [...baseWhere] } }],
  }
}

function liveTenantRows(tenantId: string): RowAccessTerm[] {
  return [{ op: 'eq', column: 'tenant_id', value: tenantId }, { op: 'isNull', column: 'deleted_at' }]
}

function activeStaffRows(tenantId: string): RowAccessTerm[] {
  return [...liveTenantRows(tenantId), { op: 'eq', column: 'is_active', value: true }]
}

function principalTeamMembership(staffTable: string, userId: string, tenantId: string, teamColumn: string): RowAccessTerm {
  return {
    op: 'exists',
    table: staffTable,
    joinColumn: 'team_id',
    parentColumn: assertAccessIdentifier(teamColumn),
    where: [{ op: 'eq', column: 'user_id', value: userId }, ...activeStaffRows(tenantId)],
  }
}

function assignmentTerm(
  table: string,
  entityId: string,
  access: Pick<RelationshipAccess, 'tenantId'>,
  match: RowAccessTerm,
): RowAccessTerm {
  return {
    op: 'exists',
    table,
    joinColumn: 'record_id',
    parentColumn: 'id',
    where: [{ op: 'eq', column: 'entity_id', value: entityId }, ...liveTenantRows(access.tenantId), match],
  }
}

function subordinateTerms(
  userColumns: readonly string[],
  userId: string,
  access: Pick<RelationshipAccess, 'tenantId' | 'hierarchy'>,
  context: Pick<RowAccessDecisionContext, 'tableOf'>,
): RowAccessTerm[] {
  const capped = access.hierarchy?.cappedDescendantIds ?? null
  if (capped !== null) {
    const values = Array.from(new Set(capped)).sort(compareCodeUnits)
    if (values.length === 0) return []
    return userColumns.map((column) => ({ op: 'in', column, values }))
  }
  const closureTable = context.tableOf(REPORTING_CLOSURE_ENTITY_ID)
  if (!closureTable) return []
  const depths = depthCapValues(access.hierarchy?.depthCap ?? DEFAULT_REPORTING_DEPTH_CAP)
  return userColumns.map((column) => ({
    op: 'exists',
    table: closureTable,
    joinColumn: 'descendant_user_id',
    parentColumn: column,
    where: [
      { op: 'eq', column: 'ancestor_user_id', value: userId },
      { op: 'eq', column: 'tenant_id', value: access.tenantId },
      { op: 'in', column: 'depth', values: depths },
    ],
  }))
}

export function bindingUsesAssignments(binding: AccessScopeRelationshipBinding): boolean {
  return binding.team?.kind === 'assignments' || [...(binding.owner ?? []), ...(binding.assignee ?? [])].length === 0
}

function relationshipUserColumns(binding: AccessScopeRelationshipBinding): string[] {
  return [...(binding.owner ?? []), ...(binding.assignee ?? [])].map(assertAccessIdentifier)
}

function assignmentTableOf(
  binding: AccessScopeRelationshipBinding,
  context: Pick<RowAccessDecisionContext, 'tableOf'>,
): string | null {
  return bindingUsesAssignments(binding) ? context.tableOf(RECORD_ASSIGNMENT_ENTITY_ID) : null
}

export function buildOwnTerms(
  entityId: string,
  binding: AccessScopeRelationshipBinding,
  userId: string,
  access: Pick<RelationshipAccess, 'tenantId'>,
  context: Pick<RowAccessDecisionContext, 'tableOf'>,
): RowAccessTerm[] {
  const members: RowAccessTerm[] = relationshipUserColumns(binding).map((column) => ({ op: 'eq', column, value: userId }))
  const assignmentTable = assignmentTableOf(binding, context)
  if (assignmentTable) {
    members.push(assignmentTerm(assignmentTable, entityId, access, { op: 'eq', column: 'user_id', value: userId }))
  }
  return members
}

export function buildTeamTerms(
  entityId: string,
  binding: AccessScopeRelationshipBinding,
  userId: string,
  access: Pick<RelationshipAccess, 'tenantId'>,
  context: Pick<RowAccessDecisionContext, 'tableOf'>,
): RowAccessTerm[] {
  if (!binding.team) return []
  const staffTable = context.tableOf(STAFF_TEAM_MEMBER_ENTITY_ID)
  if (!staffTable) return []
  if (binding.team.kind === 'record_team') {
    return [principalTeamMembership(staffTable, userId, access.tenantId, binding.team.column)]
  }
  if (binding.team.kind === 'owner_team') {
    return (binding.owner ?? []).map(assertAccessIdentifier).map((column) => ({
      op: 'exists',
      table: staffTable,
      joinColumn: 'user_id',
      parentColumn: column,
      where: [
        ...activeStaffRows(access.tenantId),
        { op: 'isNull', column: 'team_id', negate: true },
        principalTeamMembership(staffTable, userId, access.tenantId, 'team_id'),
      ],
    }))
  }
  const assignmentTable = assignmentTableOf(binding, context)
  if (!assignmentTable) return []
  return [assignmentTerm(assignmentTable, entityId, access, {
    op: 'and',
    terms: [
      { op: 'isNull', column: 'team_id', negate: true },
      principalTeamMembership(staffTable, userId, access.tenantId, 'team_id'),
    ],
  })]
}

export function buildSubordinateTerms(
  entityId: string,
  binding: AccessScopeRelationshipBinding,
  userId: string,
  access: Pick<RelationshipAccess, 'tenantId' | 'hierarchy'>,
  context: Pick<RowAccessDecisionContext, 'tableOf'>,
): RowAccessTerm[] {
  if (!binding.hierarchy) return []
  const members = subordinateTerms(relationshipUserColumns(binding), userId, access, context)
  const assignmentTable = assignmentTableOf(binding, context)
  if (assignmentTable) {
    for (const term of subordinateTerms(['user_id'], userId, access, context)) {
      members.push(assignmentTerm(assignmentTable, entityId, access, term))
    }
  }
  return members
}

export function buildShareTerms(
  entityId: string,
  binding: AccessScopeRelationshipBinding,
  userId: string,
  access: Pick<RelationshipAccess, 'tenantId' | 'shares'>,
  context: Pick<RowAccessDecisionContext, 'tableOf'>,
): RowAccessTerm[] {
  if (!binding.sharing || !access.shares) return []
  const shareTable = context.tableOf(RECORD_SHARE_ENTITY_ID)
  if (!shareTable) return []
  const grantees: RowAccessTerm[] = [{
    op: 'and',
    terms: [{ op: 'eq', column: 'grantee_kind', value: 'user' }, { op: 'eq', column: 'grantee_id', value: userId }],
  }]
  const staffTable = context.tableOf(STAFF_TEAM_MEMBER_ENTITY_ID)
  if (staffTable) {
    grantees.push({
      op: 'and',
      terms: [
        { op: 'eq', column: 'grantee_kind', value: 'team' },
        principalTeamMembership(staffTable, userId, access.tenantId, 'grantee_id'),
      ],
    })
  }
  const userRoleTable = context.tableOf(USER_ROLE_ENTITY_ID)
  if (userRoleTable) {
    grantees.push({
      op: 'and',
      terms: [
        { op: 'eq', column: 'grantee_kind', value: 'role' },
        {
          op: 'exists',
          table: userRoleTable,
          joinColumn: 'role_id',
          parentColumn: 'grantee_id',
          where: [{ op: 'eq', column: 'user_id', value: userId }, { op: 'isNull', column: 'deleted_at' }],
        },
      ],
    })
  }
  const where: RowAccessTerm[] = [{ op: 'eq', column: 'entity_id', value: entityId }, ...liveTenantRows(access.tenantId)]
  if (access.shares === 'edit') where.push({ op: 'eq', column: 'access', value: 'edit' })
  where.push({ op: 'or', terms: grantees })
  return [{ op: 'exists', table: shareTable, joinColumn: 'record_id', parentColumn: 'id', where }]
}

export function buildRelationshipTerm(
  entityId: string,
  binding: AccessScopeRelationshipBinding,
  access: RelationshipAccess,
  context: Pick<RowAccessDecisionContext, 'tableOf'>,
): RowAccessTerm {
  const members: RowAccessTerm[] = []
  const userId = access.userId
  if (userId) {
    members.push(...buildOwnTerms(entityId, binding, userId, access, context))
    if (access.team) members.push(...buildTeamTerms(entityId, binding, userId, access, context))
    if (access.subordinates) members.push(...buildSubordinateTerms(entityId, binding, userId, access, context))
    members.push(...buildShareTerms(entityId, binding, userId, access, context))
  }
  const broadOrganizationIds = Array.from(new Set(access.broadOrganizationIds)).sort(compareCodeUnits)
  if (broadOrganizationIds.length > 0) {
    members.push({ op: 'in', column: 'organization_id', values: broadOrganizationIds })
  }
  return { op: 'or', terms: members }
}

function isTermsResult(value: RowAccessTerm | TermsResult): value is TermsResult {
  return 'kind' in value
}

function recordOrganizationTerm(
  entityId: string,
  organizations: OrganizationScope,
  context: RowAccessDecisionContext,
): RowAccessTerm | TermsResult | null {
  if (organizations === null) return null
  const table = context.tableOf(entityId)
  if (table && context.tableHasColumn && !context.tableHasColumn(table, 'organization_id')) return null
  const values = Array.from(new Set(organizations)).sort(compareCodeUnits)
  if (values.length === 0) return deny(ROW_ACCESS_DENY_REASONS.noOrganizations)
  return { op: 'in', column: 'organization_id', values }
}

function buildEntityTerms(
  entityId: string,
  baseScope: RowAccessScope | null,
  context: RowAccessDecisionContext,
  visiting: ReadonlySet<string>,
): TermsResult {
  if (visiting.has(entityId)) return deny(ROW_ACCESS_DENY_REASONS.parentCycle)
  const bindings = context.bindingsOf(entityId)
  if (!bindings) return { kind: 'terms', terms: [] }
  const terms: RowAccessTerm[] = []
  const recordScope = context.recordScopeOf?.(entityId) ?? null
  const scope = recordScope ?? baseScope
  const organizationTerm = recordOrganizationTerm(entityId, recordScope?.organizations ?? null, context)
  if (organizationTerm) {
    if (isTermsResult(organizationTerm)) return organizationTerm
    terms.push(organizationTerm)
  }
  const restrictions = scope ? [...bindings.restrictions].sort(compareRestrictionBindings) : []
  for (const binding of restrictions) {
    const resolved = scope?.restrictions[binding.dimension]
    if (resolved === undefined) continue
    const values = Array.from(new Set(resolved)).sort(compareCodeUnits)
    if (values.length === 0) return deny(ROW_ACCESS_DENY_REASONS.emptyRestriction)
    const term = restrictionTerm(binding, values, context)
    if (isTermsResult(term)) return term
    terms.push(term)
  }
  const relationship = bindings.relationship ? context.relationshipOf?.(entityId) ?? null : null
  if (bindings.relationship && relationship) {
    terms.push(buildRelationshipTerm(entityId, bindings.relationship, relationship, context))
  }
  const parent = bindings.parent
  if (parent) {
    const parentTerms = buildEntityTerms(parent.parent.entityId, baseScope, context, new Set([...visiting, entityId]))
    if (parentTerms.kind === 'deny') {
      if (parentTerms.reason !== ROW_ACCESS_DENY_REASONS.noOrganizations) return parentTerms
      terms.push({ op: 'isNull', column: assertAccessIdentifier(parent.parent.column) })
      return { kind: 'terms', terms }
    }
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
  if (!isEntityRowGoverned(context.bindingsOf(entityId))) return UNRESTRICTED
  if (scope && scope.organizations !== null && scope.organizations.length === 0) {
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
