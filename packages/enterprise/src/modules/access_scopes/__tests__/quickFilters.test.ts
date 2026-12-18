/** @jest-environment node */

import { describe, expect, it, jest } from '@jest/globals'
import { createContainer, type AwilixContainer } from 'awilix'
import { compileRowAccessTermsSql, narrowRowAccessDecision, type RowAccessDecision } from '@open-mercato/shared/lib/access'
import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, DummyDriver } from 'kysely'
import type { InterceptorContext, InterceptorRequest } from '@open-mercato/shared/lib/crud/api-interceptor'
import { defineRelationshipBinding } from '../lib/declarations'
import type { AccessScopeEntityBindings } from '../lib/registry'
import {
  ACCESS_SCOPE_QUICK_FILTER_PARAM,
  ACCESS_SCOPE_QUICK_FILTER_TARGETS,
  buildQuickFilterTerm,
  parseQuickFilterView,
  QUICK_FILTER_MATCH_NONE,
} from '../lib/quickFilters'
import {
  RECORD_ASSIGNMENT_ENTITY_ID,
  RECORD_SHARE_ENTITY_ID,
  REPORTING_CLOSURE_ENTITY_ID,
  STAFF_TEAM_MEMBER_ENTITY_ID,
  USER_ROLE_ENTITY_ID,
} from '../lib/rowAccess'
import dealQuickFilterWidget from '../widgets/injection/deal-quick-filters/widget'
import { createQuickFilterBefore, type QuickFilterDeps } from '../services/quickFilterInterceptor'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const TENANT = '00000000-0000-4000-8000-000000000001'
const ME = '00000000-0000-4000-8000-000000000002'
const DEAL = 'customers:customer_deal'
const PRODUCT = 'catalog:catalog_product'
const ID_B = '10000000-0000-4000-8000-00000000000b'

const TABLES: Record<string, string> = {
  [DEAL]: 'customer_deals',
  [PRODUCT]: 'catalog_products',
  [RECORD_ASSIGNMENT_ENTITY_ID]: 'access_scope_record_assignments',
  [REPORTING_CLOSURE_ENTITY_ID]: 'access_scope_reporting_closure',
  [STAFF_TEAM_MEMBER_ENTITY_ID]: 'staff_team_members',
  [RECORD_SHARE_ENTITY_ID]: 'access_scope_record_shares',
  [USER_ROLE_ENTITY_ID]: 'user_roles',
}
const context = { tableOf: (entityId: string) => TABLES[entityId] ?? null }
const access = { userId: ME, tenantId: TENANT, hierarchy: { depthCap: 2, cappedDescendantIds: null } }

const dealBinding = defineRelationshipBinding({ entityId: DEAL, owner: ['owner_user_id'], team: { kind: 'owner_team' }, hierarchy: true })
const productBinding = defineRelationshipBinding({ entityId: PRODUCT, team: { kind: 'assignments' }, hierarchy: true })

const liveAssignmentWhere = (entityId: string) => [
  { op: 'eq', column: 'entity_id', value: entityId },
  { op: 'eq', column: 'tenant_id', value: TENANT },
  { op: 'isNull', column: 'deleted_at' },
]

describe('quick filter term compilation', () => {
  it('compiles Mine to the owner column, and to the assignments table for assignment bindings', () => {
    expect(buildQuickFilterTerm(DEAL, dealBinding, 'mine', access, context)).toEqual({
      op: 'or',
      terms: [{ op: 'eq', column: 'owner_user_id', value: ME }],
    })
    expect(buildQuickFilterTerm(PRODUCT, productBinding, 'mine', access, context)).toEqual({
      op: 'or',
      terms: [{
        op: 'exists',
        table: 'access_scope_record_assignments',
        joinColumn: 'record_id',
        parentColumn: 'id',
        where: [...liveAssignmentWhere(PRODUCT), { op: 'eq', column: 'user_id', value: ME }],
      }],
    })
  })

  it('compiles My team to own plus the team source', () => {
    const term = buildQuickFilterTerm(DEAL, dealBinding, 'team', access, context)
    expect(term).toMatchObject({ op: 'or', terms: [{ op: 'eq', column: 'owner_user_id', value: ME }, { op: 'exists', table: 'staff_team_members', parentColumn: 'owner_user_id' }] })
    const withoutStaff = buildQuickFilterTerm(DEAL, dealBinding, 'team', access, { tableOf: (entityId) => (entityId === STAFF_TEAM_MEMBER_ENTITY_ID ? null : context.tableOf(entityId)) })
    expect(withoutStaff).toEqual({ op: 'or', terms: [{ op: 'eq', column: 'owner_user_id', value: ME }] })
  })

  it('compiles My reports to the closure within the depth cap, without own records', () => {
    expect(buildQuickFilterTerm(DEAL, dealBinding, 'reports', access, context)).toEqual({
      op: 'or',
      terms: [{
        op: 'exists',
        table: 'access_scope_reporting_closure',
        joinColumn: 'descendant_user_id',
        parentColumn: 'owner_user_id',
        where: [
          { op: 'eq', column: 'ancestor_user_id', value: ME },
          { op: 'eq', column: 'tenant_id', value: TENANT },
          { op: 'in', column: 'depth', values: [1, 2] },
        ],
      }],
    })
    const product = buildQuickFilterTerm(PRODUCT, productBinding, 'reports', access, context)
    expect(product).toMatchObject({
      op: 'or',
      terms: [{ op: 'exists', table: 'access_scope_record_assignments', where: expect.arrayContaining([expect.objectContaining({ op: 'exists', table: 'access_scope_reporting_closure', parentColumn: 'user_id' })]) }],
    })
  })

  it('matches nothing for My reports without a hierarchy and uses the capped set when present', () => {
    const flat = defineRelationshipBinding({ entityId: DEAL, owner: ['owner_user_id'] })
    expect(buildQuickFilterTerm(DEAL, flat, 'reports', access, context)).toEqual({ op: 'or', terms: [] })
    const capped = buildQuickFilterTerm(DEAL, dealBinding, 'reports', { ...access, hierarchy: { depthCap: 5, cappedDescendantIds: ['b', 'a'] } }, context)
    expect(capped).toEqual({ op: 'or', terms: [{ op: 'in', column: 'owner_user_id', values: ['a', 'b'] }] })
  })

  it('compiles Unassigned to empty owner columns or no live assignment', () => {
    expect(buildQuickFilterTerm(DEAL, dealBinding, 'unassigned', access, context)).toEqual({
      op: 'and',
      terms: [{ op: 'isNull', column: 'owner_user_id' }],
    })
    expect(buildQuickFilterTerm(PRODUCT, productBinding, 'unassigned', access, context)).toEqual({
      op: 'and',
      terms: [{
        op: 'not',
        term: { op: 'exists', table: 'access_scope_record_assignments', joinColumn: 'record_id', parentColumn: 'id', where: liveAssignmentWhere(PRODUCT) },
      }],
    })
    expect(buildQuickFilterTerm(PRODUCT, productBinding, 'unassigned', access, { tableOf: () => null })).toEqual({ op: 'or', terms: [] })
  })

  it('parses only the declared views', () => {
    expect(parseQuickFilterView(undefined)).toBeUndefined()
    expect(parseQuickFilterView('')).toBeUndefined()
    expect(parseQuickFilterView('mine')).toBe('mine')
    expect(parseQuickFilterView(['team'])).toBe('team')
    expect(parseQuickFilterView('everyone')).toBeNull()
    expect(parseQuickFilterView('shared')).toBe('shared')
  })

  it('compiles Shared with me to a live share for the user, its teams or its roles, at any level', () => {
    const sharingDeal = defineRelationshipBinding({ entityId: DEAL, owner: ['owner_user_id'], team: { kind: 'owner_team' }, sharing: true })
    const term = buildQuickFilterTerm(DEAL, sharingDeal, 'shared', access, context)
    expect(term.op).toBe('or')
    if (term.op !== 'or') return
    expect(term.terms).toHaveLength(1)
    const [share] = term.terms
    expect(share).toMatchObject({ op: 'exists', table: 'access_scope_record_shares', joinColumn: 'record_id', parentColumn: 'id' })
    if (share.op !== 'exists') return
    expect(share.where).toEqual(expect.arrayContaining([
      { op: 'eq', column: 'entity_id', value: DEAL },
      { op: 'eq', column: 'tenant_id', value: TENANT },
      { op: 'isNull', column: 'deleted_at' },
    ]))
    expect(share.where.some((entry) => entry.op === 'eq' && entry.column === 'access')).toBe(false)
    const grantees = share.where.find((entry) => entry.op === 'or')
    expect(grantees && grantees.op === 'or' ? grantees.terms : []).toHaveLength(3)
    expect(JSON.stringify(grantees)).toContain('"grantee_kind","value":"user"')
    expect(JSON.stringify(grantees)).toContain(ME)
    expect(JSON.stringify(term)).not.toContain('owner_user_id')
  })

  it('matches nothing for Shared with me when the record type does not share', () => {
    expect(buildQuickFilterTerm(DEAL, dealBinding, 'shared', access, context)).toEqual(QUICK_FILTER_MATCH_NONE)
  })

  it('offers Shared with me on the deals list', () => {
    const values = dealQuickFilterWidget.filters.flatMap((filter) => (filter.options ?? []).map((option) => option.value))
    expect(values).toEqual(['mine', 'team', 'reports', 'shared', 'unassigned'])
  })
})

describe('quick filter interceptor', () => {
  const target = ACCESS_SCOPE_QUICK_FILTER_TARGETS[0]
  const container = createContainer() as AwilixContainer
  const bindings: AccessScopeEntityBindings = { entityId: DEAL, restrictions: [], relationship: { ...dealBinding, moduleId: 'test' }, parent: null, fields: [] }
  const interceptorContext: InterceptorContext = {
    userId: ME,
    organizationId: '',
    tenantId: TENANT,
    em: {} as InterceptorContext['em'],
    container,
  }
  const request = (query: Record<string, unknown>): InterceptorRequest => ({
    method: 'GET',
    url: 'http://localhost/api/customers/deals',
    headers: {},
    query,
  })

  const MINE = { op: 'or', terms: [{ op: 'eq', column: 'owner_user_id', value: ME }] }

  function setup(options: { relationship?: boolean; subjectUserId?: string | null } = {}) {
    const deps: QuickFilterDeps = {
      bindingsOf: (entityId) => (entityId === DEAL && options.relationship !== false ? bindings : null),
      tableOf: (_container, entityId) => TABLES[entityId] ?? null,
      resolveSubjectUserId: jest.fn(async (_container: AwilixContainer, principalId: string) => (
        options.subjectUserId === undefined ? principalId : options.subjectUserId
      )),
      resolveReach: jest.fn(async () => ({ depthCap: 5, cappedDescendantIds: null })),
    }
    return { before: createQuickFilterBefore(target, deps), deps }
  }

  it('targets the customers deals list', () => {
    expect(target).toEqual({ entityId: DEAL, routePath: 'customers/deals', tableId: 'customers.deals.list' })
  })

  it('leaves requests without the parameter untouched', async () => {
    const { before, deps } = setup()
    await expect(before(request({ page: '1' }), interceptorContext)).resolves.toEqual({ ok: true })
    expect(deps.resolveSubjectUserId).not.toHaveBeenCalled()
  })

  it('rejects an unknown view', async () => {
    const { before } = setup()
    await expect(before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'all' }), interceptorContext)).resolves.toMatchObject({ ok: false, statusCode: 400 })
  })

  it('contributes the view as an access term and leaves requested ids to the factory', async () => {
    const { before } = setup()
    const result = await before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'mine', ids: ID_B, page: '1' }), interceptorContext)
    expect(result).toEqual({
      ok: true,
      query: { [ACCESS_SCOPE_QUICK_FILTER_PARAM]: undefined, ids: ID_B, page: '1' },
      accessTerms: [MINE],
    })
  })

  it('has no id cap: the narrowing is a SQL term, not an id list', async () => {
    const { before } = setup()
    const result = await before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'team' }), interceptorContext)
    expect(result.query).not.toHaveProperty('ids')
    expect(result.accessTerms).toHaveLength(1)
    const database = new Kysely<Record<string, Record<string, unknown>>>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const compiled = database
      .selectFrom('customer_deals as d')
      .select('d.id')
      .where(compileRowAccessTermsSql(result.accessTerms ?? [], { alias: 'd' }))
      .compile()
    expect(compiled.sql).not.toMatch(/limit/i)
    expect(compiled.sql).not.toMatch(/"d"\."id" in/)
    expect(compiled.sql).toContain('"d"."owner_user_id" = $1')
  })

  it('never widens: the terms AND into the access decision, and a denied decision stays denied', async () => {
    const { before } = setup()
    const result = await before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'mine' }), interceptorContext)
    const decision: RowAccessDecision = { kind: 'terms', terms: [{ op: 'eq', column: 'pipeline_id', value: 'p' }], fingerprint: 'f' }
    expect(narrowRowAccessDecision(decision, result.accessTerms)).toMatchObject({
      kind: 'terms',
      terms: [{ op: 'eq', column: 'pipeline_id', value: 'p' }, MINE],
    })
    const denied: RowAccessDecision = { kind: 'deny', reason: 'test' }
    expect(narrowRowAccessDecision(denied, result.accessTerms)).toBe(denied)
    expect(narrowRowAccessDecision({ kind: 'unrestricted' }, result.accessTerms)).toMatchObject({ kind: 'terms', terms: [MINE] })
  })

  it('matches nothing without a relationship binding or a subject user', async () => {
    const unbound = setup({ relationship: false })
    await expect(unbound.before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'unassigned' }), interceptorContext))
      .resolves.toMatchObject({ ok: true, accessTerms: [QUICK_FILTER_MATCH_NONE] })
    const subjectless = setup({ subjectUserId: null })
    await expect(subjectless.before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'mine' }), interceptorContext))
      .resolves.toMatchObject({ ok: true, accessTerms: [QUICK_FILTER_MATCH_NONE] })
  })

  it('loads the reporting reach only for My reports', async () => {
    const { before, deps } = setup()
    await before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'mine' }), interceptorContext)
    expect(deps.resolveReach).not.toHaveBeenCalled()
    await before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'reports' }), interceptorContext)
    expect(deps.resolveReach).toHaveBeenCalledWith(container, TENANT, ME)
  })
})
