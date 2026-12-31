/** @jest-environment node */

import { describe, expect, it } from '@jest/globals'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { createMemoryStrategy } from '@open-mercato/cache'
import {
  compileRowAccessTermsSql,
  type PrincipalAccessSubject,
  type RowAccessDecision,
} from '@open-mercato/shared/lib/access'
import { EnterpriseRbacService } from '../services/enterpriseRbacService'
import { createAccessScopeQueryHook } from '../services/accessScopeQueryHook'
import {
  buildRowAccessDecision,
  RECORD_ASSIGNMENT_ENTITY_ID,
  REPORTING_CLOSURE_ENTITY_ID,
  STAFF_TEAM_MEMBER_ENTITY_ID,
  type RelationshipAccess,
  type RelationshipHierarchyReach,
} from '../lib/rowAccess'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createReportingReachLoader } from '../services/reportingLines'
import type { AccessScopeEntityBindings } from '../lib/registry'
import {
  defineParentBinding,
  defineRelationshipBinding,
  defineRestrictionBinding,
  type AccessScopeRelationshipBinding,
} from '../lib/declarations'
import {
  isPresetNoWider,
  OPEN_VISIBILITY_RULES,
  presetToRule,
  resolveVisibilityPolicyRules,
  ruleToPreset,
  storeVisibilityPresets,
  ACCESS_SCOPE_VISIBILITY_PRESETS,
  type VisibilityPolicyRules,
} from '../lib/visibility'
import { accessScopeVisibilityPolicyUpdateSchema } from '../data/validators'
import {
  ORG_A,
  ORG_A_CHILD,
  ORG_B,
  TENANT,
  assignment,
  createEm,
  createHierarchy,
  grant,
  organizations,
  roleAcl,
  user,
  type Dataset,
} from './support/rbacFixture'

const database = new Kysely<Record<string, Record<string, unknown>>>({ dialect: {
  createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
  createIntrospector: (db) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
} })

const DEAL = 'customers:customer_deal'
const NOTE = 'customers:customer_comment'
const TASK = 'example:task'
const ME = '30000000-0000-4000-8000-000000000001'

const BASE_TABLES: Record<string, string> = {
  [DEAL]: 'customer_deals',
  [NOTE]: 'customer_comments',
  [TASK]: 'example_tasks',
  [STAFF_TEAM_MEMBER_ENTITY_ID]: 'staff_team_members',
}

function owned<T>(value: T): T & { moduleId: string } {
  return { ...value, moduleId: 'test' }
}

const dealRelationship = defineRelationshipBinding({
  entityId: DEAL,
  owner: ['owner_user_id'],
  team: { kind: 'owner_team' },
  hierarchy: true,
  sharing: true,
  broadGrant: { read: 'customers.deals.view_all', write: 'customers.deals.modify_all' },
})

function registryWith(relationship: AccessScopeRelationshipBinding, restricted = false): Map<string, AccessScopeEntityBindings> {
  return new Map<string, AccessScopeEntityBindings>([
    [relationship.entityId, {
      entityId: relationship.entityId,
      restrictions: restricted ? [owned(defineRestrictionBinding({ entityId: relationship.entityId, dimension: 'channel', column: 'channel_id' }))] : [],
      relationship: owned(relationship),
      parent: null,
      fields: [],
    }],
    [NOTE, {
      entityId: NOTE,
      restrictions: [],
      relationship: null,
      parent: owned(defineParentBinding({ entityId: NOTE, parent: { entityId: DEAL, column: 'deal_id' } })),
      fields: [],
    }],
  ])
}

const dealRegistry = registryWith(dealRelationship)

function access(overrides: Partial<RelationshipAccess> = {}): RelationshipAccess {
  return { userId: ME, tenantId: TENANT, team: false, subordinates: false, broadOrganizationIds: [], ...overrides }
}

function render(decision: RowAccessDecision) {
  if (decision.kind !== 'terms') throw new Error(`[internal] expected terms, got ${decision.kind}`)
  const compiled = compileRowAccessTermsSql(decision.terms, { alias: 'root' }).compile(database)
  return { sql: compiled.sql, params: compiled.parameters }
}

function decideRelationship(
  entityId: string,
  relationship: RelationshipAccess | null,
  options: { registry?: Map<string, AccessScopeEntityBindings>; tables?: Record<string, string> } = {},
): RowAccessDecision {
  const registry = options.registry ?? dealRegistry
  const tables = options.tables ?? BASE_TABLES
  return buildRowAccessDecision(entityId, {
    scope: null,
    bindingsOf: (id) => registry.get(id) ?? null,
    tableOf: (id) => tables[id] ?? null,
    relationshipOf: (id) => (id === DEAL || id === TASK ? relationship : null),
  })
}

describe('relationship terms', () => {
  it('add nothing when no relationship access applies (open policy, broad grant or no policy)', () => {
    expect(decideRelationship(DEAL, null)).toEqual({ kind: 'unrestricted' })
    expect(decideRelationship(NOTE, null)).toEqual({ kind: 'unrestricted' })
  })

  it('compile own only into an owner column comparison', () => {
    expect(render(decideRelationship(DEAL, access()))).toEqual({
      sql: '"root"."owner_user_id" = $1',
      params: [ME],
    })
  })

  it('compile own + team through the owner team membership in staff', () => {
    expect(render(decideRelationship(DEAL, access({ team: true })))).toEqual({
      sql: '("root"."owner_user_id" = $1 or exists (select 1 from "staff_team_members" as "__ra_0" where "__ra_0"."user_id" = "root"."owner_user_id" and "__ra_0"."tenant_id" = $2 and "__ra_0"."deleted_at" is null and "__ra_0"."is_active" = $3 and "__ra_0"."team_id" is not null and exists (select 1 from "staff_team_members" as "__ra_1" where "__ra_1"."team_id" = "__ra_0"."team_id" and "__ra_1"."user_id" = $4 and "__ra_1"."tenant_id" = $5 and "__ra_1"."deleted_at" is null and "__ra_1"."is_active" = $6)))',
      params: [ME, TENANT, true, ME, TENANT, true],
    })
  })

  it('emit the subordinates term only once the reporting closure table exists', () => {
    expect(render(decideRelationship(DEAL, access({ subordinates: true })))).toEqual({
      sql: '"root"."owner_user_id" = $1',
      params: [ME],
    })
    const withClosure = { ...BASE_TABLES, [REPORTING_CLOSURE_ENTITY_ID]: 'access_scope_reporting_closure' }
    expect(render(decideRelationship(DEAL, access({ subordinates: true }), { tables: withClosure }))).toEqual({
      sql: '("root"."owner_user_id" = $1 or exists (select 1 from "access_scope_reporting_closure" as "__ra_0" where "__ra_0"."descendant_user_id" = "root"."owner_user_id" and "__ra_0"."ancestor_user_id" = $2 and "__ra_0"."tenant_id" = $3 and "__ra_0"."depth" in ($4, $5, $6, $7, $8)))',
      params: [ME, ME, TENANT, 1, 2, 3, 4, 5],
    })
  })

  it('skip the team term when the staff module is absent instead of widening', () => {
    const withoutStaff = { [DEAL]: 'customer_deals', [NOTE]: 'customer_comments' }
    expect(render(decideRelationship(DEAL, access({ team: true }), { tables: withoutStaff }))).toEqual({
      sql: '"root"."owner_user_id" = $1',
      params: [ME],
    })
  })

  it('admit the companies of a per-company broad grant inside the OR group', () => {
    expect(render(decideRelationship(DEAL, access({ broadOrganizationIds: [ORG_B, ORG_A, ORG_A] })))).toEqual({
      sql: '("root"."owner_user_id" = $1 or "root"."organization_id" in ($2, $3))',
      params: [ME, ORG_A, ORG_B],
    })
  })

  it('compile a record team column against the principal membership', () => {
    const registry = registryWith(defineRelationshipBinding({
      entityId: DEAL,
      assignee: ['assignee_user_id'],
      team: { kind: 'record_team', column: 'team_id' },
    }))
    expect(render(decideRelationship(DEAL, access({ team: true }), { registry }))).toEqual({
      sql: '("root"."assignee_user_id" = $1 or exists (select 1 from "staff_team_members" as "__ra_0" where "__ra_0"."team_id" = "root"."team_id" and "__ra_0"."user_id" = $2 and "__ra_0"."tenant_id" = $3 and "__ra_0"."deleted_at" is null and "__ra_0"."is_active" = $4))',
      params: [ME, ME, TENANT, true],
    })
  })

  it('match no row for an assignments-only record type until the assignments table exists, then use it', () => {
    const registry = registryWith(defineRelationshipBinding({ entityId: TASK, team: { kind: 'assignments' } }))
    expect(render(decideRelationship(TASK, access(), { registry }))).toEqual({ sql: 'false', params: [] })
    const tables = { ...BASE_TABLES, [RECORD_ASSIGNMENT_ENTITY_ID]: 'access_scope_record_assignments' }
    expect(render(decideRelationship(TASK, access(), { registry, tables }))).toEqual({
      sql: 'exists (select 1 from "access_scope_record_assignments" as "__ra_0" where "__ra_0"."record_id" = "root"."id" and "__ra_0"."entity_id" = $1 and "__ra_0"."tenant_id" = $2 and "__ra_0"."deleted_at" is null and "__ra_0"."user_id" = $3)',
      params: [TASK, TENANT, ME],
    })
  })

  it('pass the parent relationship to children and keep orphans', () => {
    expect(render(decideRelationship(NOTE, access()))).toEqual({
      sql: '("root"."deal_id" is null or exists (select 1 from "customer_deals" as "__ra_0" where "__ra_0"."id" = "root"."deal_id" and "__ra_0"."owner_user_id" = $1))',
      params: [ME],
    })
  })

  it('combine with restrictions (AND) and keep the companies check', () => {
    const registry = registryWith(dealRelationship, true)
    const decision = buildRowAccessDecision(DEAL, {
      scope: { organizations: [ORG_A], restrictions: { channel: ['c-1'] } },
      bindingsOf: (id) => registry.get(id) ?? null,
      tableOf: (id) => BASE_TABLES[id] ?? null,
      relationshipOf: () => access({ broadOrganizationIds: [ORG_A] }),
    })
    expect(render(decision)).toEqual({
      sql: '("root"."channel_id" in ($1) and ("root"."owner_user_id" = $2 or "root"."organization_id" in ($3)))',
      params: ['c-1', ME, ORG_A],
    })
    expect(buildRowAccessDecision(DEAL, {
      scope: { organizations: [], restrictions: {} },
      bindingsOf: (id) => registry.get(id) ?? null,
      tableOf: (id) => BASE_TABLES[id] ?? null,
      relationshipOf: () => access({ broadOrganizationIds: [ORG_A] }),
    })).toMatchObject({ kind: 'deny' })
  })
})

describe('visibility presets', () => {
  it('round-trip every preset', () => {
    for (const preset of ACCESS_SCOPE_VISIBILITY_PRESETS) {
      expect(ruleToPreset(presetToRule(preset))).toBe(preset)
      const stored = storeVisibilityPresets(preset, null)
      expect(resolveVisibilityPolicyRules(stored).read).toEqual(presetToRule(preset))
      expect(resolveVisibilityPolicyRules(stored).write).toEqual(presetToRule(preset))
    }
  })

  it('order presets: a write preset may only narrow the read preset', () => {
    expect(isPresetNoWider('own', 'open')).toBe(true)
    expect(isPresetNoWider('own_team', 'own_team_subordinates')).toBe(true)
    expect(isPresetNoWider('own', 'own')).toBe(true)
    expect(isPresetNoWider('open', 'own')).toBe(false)
    expect(isPresetNoWider('own_team', 'own_subordinates')).toBe(false)
    expect(isPresetNoWider('own_team_subordinates', 'own_team')).toBe(false)
  })

  it('treat a missing policy as open and clamp a stored write rule wider than read', () => {
    expect(resolveVisibilityPolicyRules(null)).toEqual(OPEN_VISIBILITY_RULES)
    const wider = { ...storeVisibilityPresets('own', null), writeRule: 'open', writeIncludeTeam: false, writeIncludeSubordinates: false }
    expect(resolveVisibilityPolicyRules(wider).write).toEqual(presetToRule('own'))
    expect(resolveVisibilityPolicyRules(storeVisibilityPresets('open', 'own'))).toEqual({
      read: { restricted: false },
      write: { restricted: true, team: false, subordinates: false },
    })
  })

  it('reject a write preset wider than the read preset in the update validator', () => {
    expect(accessScopeVisibilityPolicyUpdateSchema.safeParse({ entityId: DEAL, readPreset: 'open', writePreset: 'own' }).success).toBe(true)
    expect(accessScopeVisibilityPolicyUpdateSchema.safeParse({ entityId: DEAL, readPreset: 'own_team', writePreset: null }).success).toBe(true)
    const wider = accessScopeVisibilityPolicyUpdateSchema.safeParse({ entityId: DEAL, readPreset: 'own', writePreset: 'own_team' })
    expect(wider.success).toBe(false)
    expect(wider.error?.issues[0]).toMatchObject({ path: ['writePreset'], params: { i18nKey: 'access_scopes.errors.visibilityWriteWider' } })
    expect(accessScopeVisibilityPolicyUpdateSchema.safeParse({ entityId: DEAL, readPreset: 'everyone' }).success).toBe(false)
    expect(accessScopeVisibilityPolicyUpdateSchema.safeParse({ entityId: 'not an id', readPreset: 'open' }).success).toBe(false)
  })
})

function relationshipDataset(): Dataset {
  return {
    users: [user('u-seller'), user('u-manager'), user('u-regional'), user('u-super'), user('u-scoped')],
    userAcls: [],
    userRoles: [
      assignment('ua-seller', 'u-seller', 'r-seller'),
      assignment('ua-manager', 'u-manager', 'r-manager'),
      assignment('ua-regional', 'u-regional', 'r-regional'),
      assignment('ua-super', 'u-super', 'r-super'),
      assignment('ua-scoped', 'u-scoped', 'r-scoped'),
    ],
    roleAcls: [
      roleAcl('r-seller', ['customers.deals.view', 'customers.deals.manage'], null),
      roleAcl('r-manager', ['customers.*'], null),
      roleAcl('r-regional', ['customers.deals.view', 'customers.deals.manage', 'customers.deals.view_all'], [ORG_A]),
      roleAcl('r-super', [], null, true),
      roleAcl('r-scoped', ['customers.deals.view', 'customers.deals.manage', 'customers.deals.view_all'], null),
    ],
    organizations,
    apiKeys: [
      { id: 'key-narrow', tenantId: TENANT, organizationId: null, rolesJson: ['r-seller'], sessionUserId: 'u-manager', expiresAt: null, deletedAt: null },
      { id: 'key-broad', tenantId: TENANT, organizationId: null, rolesJson: ['r-manager'], sessionUserId: 'u-manager', expiresAt: null, deletedAt: null },
    ],
    grants: [
      grant({ subjectKind: 'role_assignment', subjectId: 'u-scoped', roleId: 'r-scoped' }),
      grant({ subjectKind: 'role_assignment', subjectId: 'u-scoped', roleId: 'r-scoped', featurePatterns: ['customers.deals.view_all'], organizationIds: [ORG_B], replacesGeneral: true }),
    ],
  }
}

function principal(userId: string, requiredFeatures: string[]): PrincipalAccessSubject {
  return { kind: 'principal', userId, tenantId: TENANT, apiKeyId: null, requiredFeatures, effectiveOrganizationId: null }
}

type ReachLoader = (tenantId: string, userId: string) => Promise<RelationshipHierarchyReach>

function relationshipHook(
  policies: Record<string, VisibilityPolicyRules>,
  options: { withPolicies?: boolean; cache?: ReturnType<typeof createMemoryStrategy>; reach?: ReachLoader } = {},
) {
  const data = relationshipDataset()
  const service = new EnterpriseRbacService(createEm(data), options.cache, createHierarchy(data))
  const policyCalls: string[] = []
  const hook = createAccessScopeQueryHook({
    resolveRbac: () => service,
    resolveTable: (id) => ({ ...BASE_TABLES, [REPORTING_CLOSURE_ENTITY_ID]: 'access_scope_reporting_closure' })[id] ?? null,
    resolveCache: () => options.cache,
    resolveReportingReach: options.reach,
    resolvePolicy: options.withPolicies === false ? undefined : async (tenantId, entityId) => {
      policyCalls.push(`${tenantId}:${entityId}`)
      return policies[entityId] ?? null
    },
    bindingsOf: (id) => dealRegistry.get(id) ?? null,
  })
  return { hook, service, policyCalls }
}

const ownPolicy: VisibilityPolicyRules = { read: presetToRule('own'), write: presetToRule('own') }
const readOpenWriteOwn: VisibilityPolicyRules = { read: presetToRule('open'), write: presetToRule('own') }

describe('accessScopeQueryHook relationship rules', () => {
  const view = ['customers.deals.view']

  it('is inert by data: without a stored policy every decision equals the hook without policies', async () => {
    const withPolicies = relationshipHook({})
    const withoutPolicies = relationshipHook({}, { withPolicies: false })
    for (const userId of ['u-seller', 'u-manager', 'u-regional', 'u-super', 'u-scoped', 'u-missing']) {
      for (const entityId of [DEAL, NOTE]) {
        const expected = await withoutPolicies.hook.decide(entityId, principal(userId, view))
        expect(expected).toEqual({ kind: 'unrestricted' })
        await expect(withPolicies.hook.decide(entityId, principal(userId, view))).resolves.toEqual(expected)
        await expect(withPolicies.hook.decideWrite(entityId, principal(userId, ['customers.deals.manage']))).resolves.toEqual(expected)
      }
    }
    expect(withPolicies.policyCalls.length).toBeGreaterThan(0)
  })

  it('governs relationship-bound entities', () => {
    const { hook } = relationshipHook({})
    expect(hook.governs(DEAL)).toBe(true)
    expect(hook.governs('customers:customer_person')).toBe(false)
  })

  it('applies own only to a principal without the broad grant', async () => {
    const { hook } = relationshipHook({ [DEAL]: ownPolicy })
    expect(render(await hook.decide(DEAL, principal('u-seller', view)))).toEqual({
      sql: '"root"."owner_user_id" = $1',
      params: ['u-seller'],
    })
    expect(render(await hook.decide(NOTE, principal('u-seller', view))).params).toEqual(['u-seller'])
  })

  it('lets the broad grant (wildcard included) and super admins bypass the relationship group', async () => {
    const { hook } = relationshipHook({ [DEAL]: ownPolicy })
    await expect(hook.decide(DEAL, principal('u-manager', view))).resolves.toEqual({ kind: 'unrestricted' })
    await expect(hook.decide(DEAL, principal('u-super', view))).resolves.toEqual({ kind: 'unrestricted' })
  })

  it('limits a broad grant to the companies where it is held', async () => {
    const { hook } = relationshipHook({ [DEAL]: ownPolicy })
    expect(render(await hook.decide(DEAL, principal('u-regional', view)))).toEqual({
      sql: '("root"."owner_user_id" = $1 or "root"."organization_id" in ($2, $3))',
      params: ['u-regional', ORG_A, ORG_A_CHILD],
    })
    expect(render(await hook.decide(DEAL, principal('u-scoped', view))).params).toEqual(['u-scoped', ORG_B])
  })

  it('evaluates the write rule only for writes and requires the write broad grant', async () => {
    const { hook } = relationshipHook({ [DEAL]: readOpenWriteOwn })
    await expect(hook.decide(DEAL, principal('u-seller', view))).resolves.toEqual({ kind: 'unrestricted' })
    expect(render(await hook.decideWrite(DEAL, principal('u-seller', ['customers.deals.manage']))).params).toEqual(['u-seller'])
    expect(render(await hook.decideWrite(DEAL, principal('u-regional', ['customers.deals.manage']))).params).toEqual(['u-regional'])
    await expect(hook.decideWrite(DEAL, principal('u-manager', ['customers.deals.manage']))).resolves.toEqual({ kind: 'unrestricted' })
    expect(render(await hook.decideWrite(NOTE, principal('u-seller', ['customers.deals.manage']))).params).toEqual(['u-seller'])
    await expect(hook.decideWrite(NOTE, principal('u-manager', ['customers.deals.manage']))).resolves.toEqual({ kind: 'unrestricted' })
  })

  it('caches read and write decisions separately', async () => {
    const cache = createMemoryStrategy()
    const { hook } = relationshipHook({ [DEAL]: readOpenWriteOwn }, { cache })
    const subject = principal('u-seller', ['customers.deals.manage'])
    await expect(hook.decide(DEAL, subject)).resolves.toEqual({ kind: 'unrestricted' })
    await expect(hook.decideWrite(DEAL, subject)).resolves.toMatchObject({ kind: 'terms' })
    await expect(hook.decide(DEAL, subject)).resolves.toEqual({ kind: 'unrestricted' })
  })

  it('clamps the broad grant of an API key to the key roles and evaluates ownership as the key owner', async () => {
    const { hook } = relationshipHook({ [DEAL]: ownPolicy })
    expect(render(await hook.decide(DEAL, { ...principal('api_key:key-narrow', view), apiKeyId: 'key-narrow' }))).toEqual({
      sql: '"root"."owner_user_id" = $1',
      params: ['u-manager'],
    })
    await expect(hook.decide(DEAL, { ...principal('api_key:key-broad', view), apiKeyId: 'key-broad' })).resolves.toEqual({ kind: 'unrestricted' })
  })

  it('resolves the broad scope through the realm service', async () => {
    const { service } = relationshipHook({})
    await expect(service.resolveRelationshipBroadScope('u-seller', 'customers.deals.view_all', { tenantId: TENANT }))
      .resolves.toEqual({ subjectId: 'u-seller', organizations: [] })
    await expect(service.resolveRelationshipBroadScope('u-manager', 'customers.deals.view_all', { tenantId: TENANT }))
      .resolves.toEqual({ subjectId: 'u-manager', organizations: null })
    await expect(service.resolveRelationshipBroadScope('u-regional', 'customers.deals.view_all', { tenantId: TENANT }))
      .resolves.toEqual({ subjectId: 'u-regional', organizations: [ORG_A, ORG_A_CHILD] })
    await expect(service.resolveRelationshipBroadScope('u-seller', null, { tenantId: TENANT }))
      .resolves.toEqual({ subjectId: 'u-seller', organizations: [] })
    await expect(service.resolveRelationshipBroadScope('u-super', null, { tenantId: TENANT }))
      .resolves.toEqual({ subjectId: 'u-super', organizations: null })
  })
})

describe('subordinates through the reporting closure', () => {
  const view = ['customers.deals.view']
  const withClosure = { ...BASE_TABLES, [REPORTING_CLOSURE_ENTITY_ID]: 'access_scope_reporting_closure' }
  const subordinatesPolicy: VisibilityPolicyRules = { read: presetToRule('own_subordinates'), write: presetToRule('own') }

  it('limits the closure term to the configured depth cap', () => {
    const decision = decideRelationship(DEAL, access({ subordinates: true, hierarchy: { depthCap: 2, cappedDescendantIds: null } }), { tables: withClosure })
    expect(render(decision)).toEqual({
      sql: '("root"."owner_user_id" = $1 or exists (select 1 from "access_scope_reporting_closure" as "__ra_0" where "__ra_0"."descendant_user_id" = "root"."owner_user_id" and "__ra_0"."ancestor_user_id" = $2 and "__ra_0"."tenant_id" = $3 and "__ra_0"."depth" in ($4, $5)))',
      params: [ME, ME, TENANT, 1, 2],
    })
  })

  it('uses the capped descendant set when the manager exceeds the reach cap, never widening', () => {
    const capped = decideRelationship(DEAL, access({ subordinates: true, hierarchy: { depthCap: 5, cappedDescendantIds: ['u-b', 'u-a', 'u-a'] } }), { tables: withClosure })
    expect(render(capped)).toEqual({
      sql: '("root"."owner_user_id" = $1 or "root"."owner_user_id" in ($2, $3))',
      params: [ME, 'u-a', 'u-b'],
    })
    const empty = decideRelationship(DEAL, access({ subordinates: true, hierarchy: { depthCap: 5, cappedDescendantIds: [] } }), { tables: withClosure })
    expect(render(empty)).toEqual({ sql: '"root"."owner_user_id" = $1', params: [ME] })
  })

  it('consults the reporting reach only for a subordinates rule', async () => {
    const reach = jest.fn<ReachLoader>(async () => ({ depthCap: 3, cappedDescendantIds: null }))
    const own = relationshipHook({ [DEAL]: ownPolicy }, { reach })
    await own.hook.decide(DEAL, principal('u-seller', view))
    const open = relationshipHook({}, { reach })
    await open.hook.decide(DEAL, principal('u-seller', view))
    expect(reach).not.toHaveBeenCalled()
    const { hook } = relationshipHook({ [DEAL]: subordinatesPolicy }, { reach })
    const decision = await hook.decide(DEAL, principal('u-seller', view))
    expect(reach).toHaveBeenCalledWith(TENANT, 'u-seller')
    expect(render(decision).params).toEqual(['u-seller', 'u-seller', TENANT, 1, 2, 3])
    expect(render(await hook.decideWrite(DEAL, principal('u-seller', ['customers.deals.manage']))).params).toEqual(['u-seller'])
  })

  it('is inert by data: without a subordinates policy no closure term or lookup is added', async () => {
    const reach = jest.fn<ReachLoader>(async () => ({ depthCap: 5, cappedDescendantIds: null }))
    const withReach = relationshipHook({}, { reach })
    const withoutReach = relationshipHook({})
    for (const userId of ['u-seller', 'u-manager']) {
      await expect(withReach.hook.decide(DEAL, principal(userId, view)))
        .resolves.toEqual(await withoutReach.hook.decide(DEAL, principal(userId, view)))
    }
    expect(reach).not.toHaveBeenCalled()
  })
})

describe('reporting reach loader', () => {
  type ClosureRow = { tenantId: string; ancestorUserId: string; descendantUserId: string; depth: number }

  function loaderFor(rows: ClosureRow[], caps: { depth: number; reach: number }) {
    const filter = (where: { tenantId: string; ancestorUserId: string; depth: { $lte: number } }) => rows.filter((row) => (
      row.tenantId === where.tenantId && row.ancestorUserId === where.ancestorUserId && row.depth <= where.depth.$lte
    ))
    const em = {
      fork: () => em,
      count: jest.fn(async (_entity: unknown, where: Parameters<typeof filter>[0]) => filter(where).length),
      find: jest.fn(async (_entity: unknown, where: Parameters<typeof filter>[0], options: { limit: number }) => filter(where)
        .sort((left, right) => left.depth - right.depth || compareIds(left.descendantUserId, right.descendantUserId))
        .slice(0, options.limit)),
    }
    const config = {
      getValue: async (_module: string, name: string) => (name === 'reporting_depth_cap' ? caps.depth : caps.reach),
    }
    const loader = createReportingReachLoader({
      resolveEm: () => em as unknown as EntityManager,
      resolveConfig: () => config,
    })
    return { loader, em }
  }

  function compareIds(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0
  }

  const row = (ancestorUserId: string, descendantUserId: string, depth: number): ClosureRow => ({ tenantId: TENANT, ancestorUserId, descendantUserId, depth })

  it('returns the depth cap and no capped set within the reach cap, including a user without reports', async () => {
    const { loader, em } = loaderFor([row('m', 'a', 1), row('m', 'b', 2)], { depth: 4, reach: 5 })
    await expect(loader(TENANT, 'm')).resolves.toEqual({ depthCap: 4, cappedDescendantIds: null })
    await expect(loader(TENANT, 'nobody')).resolves.toEqual({ depthCap: 4, cappedDescendantIds: null })
    expect(em.find).not.toHaveBeenCalled()
  })

  it('returns the capped set ordered by depth when the manager exceeds the reach cap', async () => {
    const { loader } = loaderFor([row('m', 'z', 1), row('m', 'c', 2), row('m', 'a', 1), row('m', 'deep', 3)], { depth: 2, reach: 2 })
    await expect(loader(TENANT, 'm')).resolves.toEqual({ depthCap: 2, cappedDescendantIds: ['a', 'z'] })
  })
})
