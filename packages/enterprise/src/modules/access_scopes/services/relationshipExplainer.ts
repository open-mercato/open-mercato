import type { Kysely } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { compileRowAccessTermSql, type RowAccessTerm } from '@open-mercato/shared/lib/access'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import type {
  AccessScopeEffectiveAccessBroadGrant,
  AccessScopeEffectiveAccessRelationshipDetail,
  AccessScopeEffectiveAccessRelationshipLayer,
  AccessScopeRecordRelation,
} from '../data/validators'
import { ACCESS_SCOPE_RECORD_RELATIONS } from '../data/validators'
import type { AccessScopeRelationshipBinding } from '../lib/declarations'
import { getAccessScopeEntityBindings, type AccessScopeEntityBindings } from '../lib/registry'
import type { ReportingCaps } from '../lib/reportingCaps'
import { compareCodeUnits, type OrganizationScope } from '../lib/resolution'
import {
  bindingUsesAssignments,
  buildSubordinateTerms,
  buildTeamTerms,
  RECORD_ASSIGNMENT_ENTITY_ID,
  STAFF_TEAM_MEMBER_ENTITY_ID,
  type RelationshipHierarchyReach,
} from '../lib/rowAccess'
import { tableHasColumn } from '../lib/tableColumns'
import {
  resolveVisibilityPolicyRules,
  ruleToPreset,
  type RelationshipRule,
  type VisibilityPolicyRules,
} from '../lib/visibility'
import { findVisibilityPolicy } from './visibilityPolicies'
import {
  createReportingReachLoader,
  readReportingCaps,
  type ReportingCapsConfigService,
} from './reportingLines'
import { AccessScopeReportingClosure } from '../data/entities'

export type RecordMatchResult = {
  found: boolean
  organizationId: string | null
  matches: AccessScopeRecordRelation[]
}

export type RelationshipExplainerDeps = {
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null
  tableOf: (entityId: string) => string | null
  loadPolicy: (tenantId: string, entityId: string) => Promise<VisibilityPolicyRules | null>
  resolveBroadScope: (userId: string, feature: string | null, tenantId: string) => Promise<OrganizationScope>
  readCaps: (tenantId: string) => Promise<ReportingCaps>
  loadReach: (tenantId: string, userId: string) => Promise<RelationshipHierarchyReach>
  countTeamMembers: (tenantId: string, userId: string, staffTable: string) => Promise<number>
  countSubordinates: (tenantId: string, userId: string, depthCap: number) => Promise<number>
  matchRecord: (input: {
    table: string
    tenantId: string
    recordId: string
    terms: ReadonlyArray<{ relation: AccessScopeRecordRelation; term: RowAccessTerm }>
  }) => Promise<RecordMatchResult>
}

export type RelationshipExplainInput = {
  tenantId: string
  userId: string
  entityId?: string | null
  recordId?: string | null
}

const NOT_EVALUATED: AccessScopeEffectiveAccessRelationshipLayer = { status: 'not_evaluated' }

function describeBroadScope(feature: string | null, scope: OrganizationScope): AccessScopeEffectiveAccessBroadGrant {
  if (scope === null) return { feature, scope: 'everywhere', organizationIds: [] }
  const organizationIds = Array.from(new Set(scope)).sort(compareCodeUnits)
  return { feature, scope: organizationIds.length > 0 ? 'some' : 'none', organizationIds }
}

function userColumns(columns: readonly string[] | undefined): string[] {
  return [...(columns ?? [])]
}

function assignmentRelationTerm(
  table: string,
  entityId: string,
  tenantId: string,
  userId: string,
  relation: 'owner' | 'assignee',
): RowAccessTerm {
  return {
    op: 'exists',
    table,
    joinColumn: 'record_id',
    parentColumn: 'id',
    where: [
      { op: 'eq', column: 'entity_id', value: entityId },
      { op: 'eq', column: 'tenant_id', value: tenantId },
      { op: 'isNull', column: 'deleted_at' },
      { op: 'eq', column: 'relation', value: relation },
      { op: 'eq', column: 'user_id', value: userId },
    ],
  }
}

export function buildRecordRelationTerms(
  entityId: string,
  binding: AccessScopeRelationshipBinding,
  access: { tenantId: string; userId: string; hierarchy?: RelationshipHierarchyReach },
  tableOf: (entityId: string) => string | null,
): Array<{ relation: AccessScopeRecordRelation; term: RowAccessTerm }> {
  const assignmentTable = bindingUsesAssignments(binding) ? tableOf(RECORD_ASSIGNMENT_ENTITY_ID) : null
  const own: RowAccessTerm[] = userColumns(binding.owner).map((column) => ({ op: 'eq', column, value: access.userId }))
  const assigned: RowAccessTerm[] = userColumns(binding.assignee).map((column) => ({ op: 'eq', column, value: access.userId }))
  if (assignmentTable) {
    own.push(assignmentRelationTerm(assignmentTable, entityId, access.tenantId, access.userId, 'owner'))
    assigned.push(assignmentRelationTerm(assignmentTable, entityId, access.tenantId, access.userId, 'assignee'))
  }
  const context = { tableOf }
  const team = buildTeamTerms(entityId, binding, access.userId, access, context)
  const subordinate = buildSubordinateTerms(entityId, binding, access.userId, access, context)
  const groups: Record<AccessScopeRecordRelation, RowAccessTerm[]> = { own, assigned, team, subordinate }
  return ACCESS_SCOPE_RECORD_RELATIONS
    .filter((relation) => groups[relation].length > 0)
    .map((relation) => ({ relation, term: { op: 'or', terms: groups[relation] } }))
}

export function relationshipAllows(
  rule: RelationshipRule,
  broad: AccessScopeEffectiveAccessBroadGrant,
  record: Pick<RecordMatchResult, 'organizationId' | 'matches'>,
): boolean {
  if (!rule.restricted) return true
  if (broad.scope === 'everywhere') return true
  if (broad.scope === 'some' && record.organizationId && broad.organizationIds.includes(record.organizationId)) return true
  return record.matches.some((relation) => (
    relation === 'own'
    || relation === 'assigned'
    || (relation === 'team' && rule.team)
    || (relation === 'subordinate' && rule.subordinates)
  ))
}

function layerStatus(
  rules: VisibilityPolicyRules,
  broad: { read: AccessScopeEffectiveAccessBroadGrant; write: AccessScopeEffectiveAccessBroadGrant },
): AccessScopeEffectiveAccessRelationshipDetail['status'] {
  if (!rules.read.restricted && !rules.write.restricted) return 'open'
  const readBypassed = !rules.read.restricted || broad.read.scope === 'everywhere'
  const writeBypassed = !rules.write.restricted || broad.write.scope === 'everywhere'
  return readBypassed && writeBypassed ? 'bypassed' : 'restricted'
}

export async function explainRelationshipLayer(
  input: RelationshipExplainInput,
  deps: RelationshipExplainerDeps,
): Promise<AccessScopeEffectiveAccessRelationshipLayer> {
  const entityId = input.entityId?.trim() || null
  if (!entityId) return NOT_EVALUATED
  const binding = deps.bindingsOf(entityId)?.relationship ?? null
  if (!binding) {
    return { status: 'not_applicable', entityId, policy: null, sources: null, broadGrant: null, reach: null, record: null }
  }
  const stored = await deps.loadPolicy(input.tenantId, entityId)
  const rules = stored ?? resolveVisibilityPolicyRules(null)
  const readFeature = binding.broadGrant?.read ?? null
  const writeFeature = binding.broadGrant?.write ?? null
  const broadGrant = {
    read: describeBroadScope(readFeature, await deps.resolveBroadScope(input.userId, readFeature, input.tenantId)),
    write: describeBroadScope(writeFeature, await deps.resolveBroadScope(input.userId, writeFeature, input.tenantId)),
  }
  const staffTable = binding.team ? deps.tableOf(STAFF_TEAM_MEMBER_ENTITY_ID) : null
  const caps = await deps.readCaps(input.tenantId)
  const subordinatesTotal = binding.hierarchy ? await deps.countSubordinates(input.tenantId, input.userId, caps.depth) : null
  const reach = {
    team: staffTable ? await deps.countTeamMembers(input.tenantId, input.userId, staffTable) : null,
    subordinates: subordinatesTotal === null ? null : Math.min(subordinatesTotal, caps.reach),
    subordinatesTotal,
    depthCap: caps.depth,
    reachCap: caps.reach,
    overReachCap: subordinatesTotal !== null && subordinatesTotal > caps.reach,
  }
  let record: AccessScopeEffectiveAccessRelationshipDetail['record'] = null
  const recordId = input.recordId?.trim() || null
  if (recordId) {
    const table = deps.tableOf(entityId)
    const hierarchy = binding.hierarchy ? await deps.loadReach(input.tenantId, input.userId) : undefined
    const terms = buildRecordRelationTerms(
      entityId,
      binding,
      { tenantId: input.tenantId, userId: input.userId, ...(hierarchy ? { hierarchy } : {}) },
      deps.tableOf,
    )
    const match: RecordMatchResult = table
      ? await deps.matchRecord({ table, tenantId: input.tenantId, recordId, terms })
      : { found: false, organizationId: null, matches: [] }
    const matches = ACCESS_SCOPE_RECORD_RELATIONS.filter((relation) => match.matches.includes(relation))
    record = {
      recordId,
      found: match.found,
      organizationId: match.organizationId,
      relation: match.found ? matches[0] ?? 'none' : null,
      matches,
      read: match.found ? relationshipAllows(rules.read, broadGrant.read, { ...match, matches }) : null,
      write: match.found ? relationshipAllows(rules.write, broadGrant.write, { ...match, matches }) : null,
    }
  }
  return {
    status: layerStatus(rules, broadGrant),
    entityId,
    policy: { readPreset: ruleToPreset(rules.read), writePreset: ruleToPreset(rules.write), configured: stored !== null },
    sources: {
      owner: (binding.owner ?? []).length > 0,
      assignee: (binding.assignee ?? []).length > 0,
      team: Boolean(binding.team),
      hierarchy: binding.hierarchy === true,
      assignments: bindingUsesAssignments(binding),
    },
    broadGrant,
    reach,
    record,
  }
}

type BroadScopeRbac = {
  resolveRelationshipBroadScope?: (
    principalId: string,
    feature: string | null,
    input: { tenantId: string | null },
  ) => Promise<{ organizations: OrganizationScope }>
}

type AnyDatabase = Kysely<Record<string, Record<string, unknown>>>

const RECORD_ALIAS = 'rec'

function kyselyOf(em: EntityManager): AnyDatabase {
  if (typeof em.getKysely !== 'function') {
    throw new Error('[internal] access_scopes effective access requires an EntityManager exposing getKysely()')
  }
  return em.getKysely() as unknown as AnyDatabase
}

function readCount(row: { count?: unknown } | undefined): number {
  const value = Number(row?.count ?? 0)
  return Number.isFinite(value) ? value : 0
}

export function createRelationshipExplainerDeps(container: SoftResolver): RelationshipExplainerDeps {
  const resolveEm = () => tryResolve<EntityManager>(container, 'em') ?? null
  const requireEm = () => {
    const em = resolveEm()
    if (!em) throw new Error('[internal] access_scopes effective access requires an EntityManager')
    return em.fork()
  }
  const configService = () => tryResolve<ReportingCapsConfigService>(container, 'moduleConfigService') ?? null
  return {
    bindingsOf: getAccessScopeEntityBindings,
    tableOf: (entityId) => {
      const em = resolveEm()
      return em ? resolveRegisteredEntityTableName(em, entityId) : null
    },
    loadPolicy: async (tenantId, entityId) => {
      const policy = await findVisibilityPolicy(requireEm(), tenantId, entityId)
      return policy ? resolveVisibilityPolicyRules(policy) : null
    },
    resolveBroadScope: async (userId, feature, tenantId) => {
      const rbac = tryResolve<BroadScopeRbac>(container, 'rbacService')
      if (typeof rbac?.resolveRelationshipBroadScope !== 'function') return []
      return (await rbac.resolveRelationshipBroadScope(userId, feature, { tenantId })).organizations
    },
    readCaps: (tenantId) => readReportingCaps(configService(), tenantId),
    loadReach: (tenantId, userId) => createReportingReachLoader({
      resolveEm,
      resolveConfig: configService,
      resolveCache: () => tryResolve<CacheStrategy>(container, 'cache'),
    })(tenantId, userId),
    countTeamMembers: async (tenantId, userId, staffTable) => {
      const database = kyselyOf(requireEm())
      const memberships = await database
        .selectFrom(`${staffTable} as own`)
        .select('own.team_id as team_id')
        .where('own.tenant_id', '=', tenantId)
        .where('own.user_id', '=', userId)
        .where('own.deleted_at', 'is', null)
        .where('own.team_id', 'is not', null)
        .execute()
      const teamIds = Array.from(new Set(memberships.map((row) => String(row.team_id)))).sort(compareCodeUnits)
      if (teamIds.length === 0) return 0
      const row = await database
        .selectFrom(`${staffTable} as member`)
        .select((builder) => builder.fn.count<number>('member.user_id').distinct().as('count'))
        .where('member.tenant_id', '=', tenantId)
        .where('member.deleted_at', 'is', null)
        .where('member.user_id', '!=', userId)
        .where('member.team_id', 'in', teamIds)
        .executeTakeFirst()
      return readCount(row as { count?: unknown } | undefined)
    },
    countSubordinates: (tenantId, userId, depthCap) => requireEm().count(AccessScopeReportingClosure, {
      tenantId,
      ancestorUserId: userId,
      depth: { $lte: depthCap },
    }),
    matchRecord: async ({ table, tenantId, recordId, terms }) => {
      const em = requireEm()
      const database = kyselyOf(em)
      const options = { alias: RECORD_ALIAS }
      let base = database
        .selectFrom(`${table} as ${RECORD_ALIAS}`)
        .where(`${RECORD_ALIAS}.id`, '=', recordId)
        .where(`${RECORD_ALIAS}.tenant_id`, '=', tenantId)
      if (tableHasColumn(em, table, 'deleted_at')) base = base.where(`${RECORD_ALIAS}.deleted_at`, 'is', null)
      const hasOrganization = tableHasColumn(em, table, 'organization_id')
      const row = await base
        .select(hasOrganization ? [`${RECORD_ALIAS}.id as id`, `${RECORD_ALIAS}.organization_id as organization_id`] : [`${RECORD_ALIAS}.id as id`])
        .executeTakeFirst()
      if (!row) return { found: false, organizationId: null, matches: [] }
      const matches: AccessScopeRecordRelation[] = []
      for (const entry of terms) {
        const hit = await base
          .select(`${RECORD_ALIAS}.id as id`)
          .where(compileRowAccessTermSql(entry.term, options))
          .executeTakeFirst()
        if (hit) matches.push(entry.relation)
      }
      const organizationId = (row as { organization_id?: unknown }).organization_id
      return { found: true, organizationId: typeof organizationId === 'string' ? organizationId : null, matches }
    },
  }
}
