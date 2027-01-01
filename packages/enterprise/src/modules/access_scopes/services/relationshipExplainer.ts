import type { Kysely } from 'kysely'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { isGuidShape } from '@open-mercato/shared/lib/crud/ids'
import { compileRowAccessTermSql, type RowAccessTerm } from '@open-mercato/shared/lib/access'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Role } from '@open-mercato/core/modules/auth/data/entities'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import type {
  AccessScopeEffectiveAccessBroadGrant,
  AccessScopeEffectiveAccessRecordShares,
  AccessScopeEffectiveAccessRelationshipDetail,
  AccessScopeEffectiveAccessRelationshipLayer,
  AccessScopeEffectiveAccessShare,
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
  USER_ROLE_ENTITY_ID,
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
import { findLiveRecordShares } from './recordShareStore'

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
  loadRecordShares: (input: {
    tenantId: string
    entityId: string
    recordId: string
    userId: string
  }) => Promise<AccessScopeEffectiveAccessShare[]>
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
  callerOrganizationIds?: readonly string[] | null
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

const SHARE_GRANTEE_ORDER: Record<AccessScopeEffectiveAccessShare['granteeKind'], number> = { user: 0, team: 1, role: 2 }

export function sortShareMatches(items: readonly AccessScopeEffectiveAccessShare[]): AccessScopeEffectiveAccessShare[] {
  return [...items].sort((left, right) => (
    SHARE_GRANTEE_ORDER[left.granteeKind] - SHARE_GRANTEE_ORDER[right.granteeKind]
    || compareCodeUnits(left.granteeLabel ?? left.granteeId, right.granteeLabel ?? right.granteeId)
    || compareCodeUnits(left.shareId, right.shareId)
  ))
}

export function explainRecordShares(
  rules: VisibilityPolicyRules,
  withoutShares: { read: boolean; write: boolean },
  items: readonly AccessScopeEffectiveAccessShare[],
): { shares: AccessScopeEffectiveAccessRecordShares; read: boolean; write: boolean } {
  const shareRead = rules.read.restricted && items.length > 0
  const shareWrite = rules.write.restricted && items.some((item) => item.access === 'edit')
  return {
    shares: {
      items: sortShareMatches(items),
      admitsRead: !withoutShares.read && shareRead,
      admitsWrite: !withoutShares.write && shareWrite,
    },
    read: withoutShares.read || shareRead,
    write: withoutShares.write || shareWrite,
  }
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
  const callerOrgs = input.callerOrganizationIds ?? null
  const visibleBroadScope = async (feature: string | null): Promise<OrganizationScope> => {
    const scope = await deps.resolveBroadScope(input.userId, feature, input.tenantId)
    return scope === null || callerOrgs === null ? scope : scope.filter((id) => callerOrgs.includes(id))
  }
  const broadGrant = {
    read: describeBroadScope(readFeature, await visibleBroadScope(readFeature)),
    write: describeBroadScope(writeFeature, await visibleBroadScope(writeFeature)),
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
    const rawMatch: RecordMatchResult = table
      ? await deps.matchRecord({ table, tenantId: input.tenantId, recordId, terms })
      : { found: false, organizationId: null, matches: [] }
    const inCallerScope = !rawMatch.found
      || callerOrgs === null
      || (rawMatch.organizationId !== null && callerOrgs.includes(rawMatch.organizationId))
    const match: RecordMatchResult = inCallerScope
      ? rawMatch
      : { found: false, organizationId: null, matches: [] }
    const matches = ACCESS_SCOPE_RECORD_RELATIONS.filter((relation) => match.matches.includes(relation))
    if (!match.found) {
      record = { recordId, found: false, organizationId: null, relation: null, matches, read: null, write: null, shares: null }
    } else {
      const withoutShares = {
        read: relationshipAllows(rules.read, broadGrant.read, { ...match, matches }),
        write: relationshipAllows(rules.write, broadGrant.write, { ...match, matches }),
      }
      const shareItems = binding.sharing
        ? await deps.loadRecordShares({ tenantId: input.tenantId, entityId, recordId, userId: input.userId })
        : null
      const explained = shareItems ? explainRecordShares(rules, withoutShares, shareItems) : null
      record = {
        recordId,
        found: true,
        organizationId: match.organizationId,
        relation: matches[0] ?? 'none',
        matches,
        read: explained ? explained.read : withoutShares.read,
        write: explained ? explained.write : withoutShares.write,
        shares: explained ? explained.shares : null,
      }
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
      sharing: binding.sharing === true,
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

const STAFF_TEAM_ENTITY_ID = 'staff:staff_team'

async function loadNames(em: EntityManager, entityId: string, tenantId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  const unique = Array.from(new Set(ids)).sort(compareCodeUnits)
  const table = unique.length > 0 ? resolveRegisteredEntityTableName(em, entityId) : null
  if (!table || !tableHasColumn(em, table, 'name')) return names
  const rows = await kyselyOf(em).selectFrom(table).select(['id', 'name'])
    .where('id', 'in', unique)
    .where('tenant_id', '=', tenantId)
    .execute()
  for (const row of rows) {
    if (typeof row.id === 'string' && typeof row.name === 'string') names.set(row.id, row.name)
  }
  return names
}

async function loadGranteeLabels(
  em: EntityManager,
  tenantId: string,
  rows: ReadonlyArray<{ granteeKind: string; granteeId: string }>,
): Promise<Map<string, string>> {
  const labels = new Map<string, string>()
  const teams = await loadNames(em, STAFF_TEAM_ENTITY_ID, tenantId, rows.filter((row) => row.granteeKind === 'team').map((row) => row.granteeId))
  for (const [id, name] of teams) labels.set(`team:${id}`, name)
  const roleIds = Array.from(new Set(rows.filter((row) => row.granteeKind === 'role').map((row) => row.granteeId))).sort(compareCodeUnits)
  if (roleIds.length > 0) {
    const roles = await findWithDecryption(
      em,
      Role,
      { id: { $in: roleIds }, tenantId, deletedAt: null } as FilterQuery<Role>,
      { fields: ['id', 'name'] },
      { tenantId, organizationId: null },
    )
    for (const role of roles) labels.set(`role:${role.id}`, role.name)
  }
  return labels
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
        .where('own.is_active', '=', true)
        .where('own.team_id', 'is not', null)
        .execute()
      const teamIds = Array.from(new Set(memberships.map((row) => String(row.team_id)))).sort(compareCodeUnits)
      if (teamIds.length === 0) return 0
      const row = await database
        .selectFrom(`${staffTable} as member`)
        .select((builder) => builder.fn.count<number>('member.user_id').distinct().as('count'))
        .where('member.tenant_id', '=', tenantId)
        .where('member.deleted_at', 'is', null)
        .where('member.is_active', '=', true)
        .where('member.user_id', '!=', userId)
        .where('member.team_id', 'in', teamIds)
        .executeTakeFirst()
      return readCount(row as { count?: unknown } | undefined)
    },
    loadRecordShares: async ({ tenantId, entityId, recordId, userId }) => {
      const em = requireEm()
      const rows = await findLiveRecordShares(em, tenantId, entityId, [recordId])
      if (rows.length === 0) return []
      const database = kyselyOf(em)
      const teamIds = new Set<string>()
      const staffTable = resolveRegisteredEntityTableName(em, STAFF_TEAM_MEMBER_ENTITY_ID)
      if (staffTable && rows.some((row) => row.granteeKind === 'team')) {
        const memberships = await database.selectFrom(staffTable).select('team_id')
          .where('tenant_id', '=', tenantId)
          .where('user_id', '=', userId)
          .where('deleted_at', 'is', null)
          .where('is_active', '=', true)
          .where('team_id', 'is not', null)
          .execute()
        for (const row of memberships) if (typeof row.team_id === 'string') teamIds.add(row.team_id)
      }
      const roleIds = new Set<string>()
      const userRoleTable = resolveRegisteredEntityTableName(em, USER_ROLE_ENTITY_ID)
      if (userRoleTable && rows.some((row) => row.granteeKind === 'role')) {
        const links = await database.selectFrom(userRoleTable).select('role_id')
          .where('user_id', '=', userId)
          .where('deleted_at', 'is', null)
          .execute()
        for (const row of links) if (typeof row.role_id === 'string') roleIds.add(row.role_id)
      }
      const matching = rows.filter((row) => (
        (row.granteeKind === 'user' && row.granteeId === userId)
        || (row.granteeKind === 'team' && teamIds.has(row.granteeId))
        || (row.granteeKind === 'role' && roleIds.has(row.granteeId))
      ))
      const labels = await loadGranteeLabels(em, tenantId, matching)
      return matching.map((row) => ({
        shareId: row.id,
        granteeKind: row.granteeKind,
        granteeId: row.granteeId,
        granteeLabel: labels.get(`${row.granteeKind}:${row.granteeId}`) ?? null,
        access: row.access,
      }))
    },
    countSubordinates: (tenantId, userId, depthCap) => requireEm().count(AccessScopeReportingClosure, {
      tenantId,
      ancestorUserId: userId,
      depth: { $lte: depthCap },
    }),
    matchRecord: async ({ table, tenantId, recordId, terms }) => {
      if (!isGuidShape(recordId)) return { found: false, organizationId: null, matches: [] }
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
