/** @jest-environment node */

import { describe, expect, it, jest } from '@jest/globals'
import { createContainer, type AwilixContainer } from 'awilix'
import type { RowAccessDecision } from '@open-mercato/shared/lib/access'
import type { InterceptorContext, InterceptorRequest } from '@open-mercato/shared/lib/crud/api-interceptor'
import { defineRelationshipBinding } from '../lib/declarations'
import type { AccessScopeEntityBindings } from '../lib/registry'
import {
  ACCESS_SCOPE_QUICK_FILTER_PARAM,
  ACCESS_SCOPE_QUICK_FILTER_TARGETS,
  buildQuickFilterTerm,
  intersectQuickFilterIds,
  parseQuickFilterView,
  QUICK_FILTER_NO_MATCH_ID,
} from '../lib/quickFilters'
import { RECORD_ASSIGNMENT_ENTITY_ID, REPORTING_CLOSURE_ENTITY_ID, STAFF_TEAM_MEMBER_ENTITY_ID } from '../lib/rowAccess'
import { createQuickFilterBefore, type QuickFilterDeps, type QuickFilterIdQuery } from '../services/quickFilterInterceptor'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const TENANT = '00000000-0000-4000-8000-000000000001'
const ME = '00000000-0000-4000-8000-000000000002'
const DEAL = 'customers:customer_deal'
const PRODUCT = 'catalog:catalog_product'
const ID_A = '10000000-0000-4000-8000-00000000000a'
const ID_B = '10000000-0000-4000-8000-00000000000b'

const TABLES: Record<string, string> = {
  [DEAL]: 'customer_deals',
  [PRODUCT]: 'catalog_products',
  [RECORD_ASSIGNMENT_ENTITY_ID]: 'access_scope_record_assignments',
  [REPORTING_CLOSURE_ENTITY_ID]: 'access_scope_reporting_closure',
  [STAFF_TEAM_MEMBER_ENTITY_ID]: 'staff_team_members',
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

  it('parses only the declared views and intersects requested ids', () => {
    expect(parseQuickFilterView(undefined)).toBeUndefined()
    expect(parseQuickFilterView('')).toBeUndefined()
    expect(parseQuickFilterView('mine')).toBe('mine')
    expect(parseQuickFilterView(['team'])).toBe('team')
    expect(parseQuickFilterView('everyone')).toBeNull()
    expect(intersectQuickFilterIds([ID_A, ID_B], undefined)).toEqual([ID_A, ID_B])
    expect(intersectQuickFilterIds([ID_A, ID_B], `${ID_B}, other`)).toEqual([ID_B])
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

  function setup(options: { decision?: RowAccessDecision; matched?: string[]; relationship?: boolean } = {}) {
    const queries: QuickFilterIdQuery[] = []
    const deps: QuickFilterDeps = {
      bindingsOf: (entityId) => (entityId === DEAL && options.relationship !== false ? bindings : null),
      resolveRouteFeatures: jest.fn(async () => ['customers.deals.view']),
      tableOf: (_container, entityId) => TABLES[entityId] ?? null,
      decide: jest.fn(async () => options.decision ?? { kind: 'unrestricted' as const }),
      resolveSubjectUserId: jest.fn(async (_container: AwilixContainer, principalId: string) => principalId),
      resolveReach: jest.fn(async () => ({ depthCap: 5, cappedDescendantIds: null })),
      runIdQuery: jest.fn(async (_container: AwilixContainer, query: QuickFilterIdQuery) => {
        queries.push(query)
        return options.matched ?? [ID_A, ID_B]
      }),
    }
    return { before: createQuickFilterBefore(target, deps), deps, queries }
  }

  it('targets the customers deals list', () => {
    expect(target).toEqual({ entityId: DEAL, routePath: 'customers/deals', tableId: 'customers.deals.list' })
  })

  it('leaves requests without the parameter untouched', async () => {
    const { before, deps } = setup()
    await expect(before(request({ page: '1' }), interceptorContext)).resolves.toEqual({ ok: true })
    expect(deps.runIdQuery).not.toHaveBeenCalled()
    expect(deps.decide).not.toHaveBeenCalled()
  })

  it('rejects an unknown view', async () => {
    const { before } = setup()
    await expect(before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'all' }), interceptorContext)).resolves.toMatchObject({ ok: false, statusCode: 400 })
  })

  it('narrows the list to matching ids, AND-ed with the access decision and requested ids', async () => {
    const decision: RowAccessDecision = { kind: 'terms', terms: [{ op: 'eq', column: 'pipeline_id', value: 'p' }], fingerprint: 'f' }
    const { before, queries, deps } = setup({ decision })
    const result = await before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'mine', ids: ID_B, page: '1' }), interceptorContext)
    expect(result).toEqual({ ok: true, query: { [ACCESS_SCOPE_QUICK_FILTER_PARAM]: undefined, ids: ID_B, page: '1' } })
    expect(queries).toEqual([{ table: 'customer_deals', tenantId: TENANT, term: { op: 'or', terms: [{ op: 'eq', column: 'owner_user_id', value: ME }] }, decision, limit: 200 }])
    expect(deps.decide).toHaveBeenCalledWith(container, DEAL, expect.objectContaining({ userId: ME, requiredFeatures: ['customers.deals.view'] }))
  })

  it('never widens: no match, a denied decision or a missing binding match nothing', async () => {
    const empty = setup({ matched: [] })
    await expect(empty.before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'team' }), interceptorContext))
      .resolves.toMatchObject({ query: { ids: QUICK_FILTER_NO_MATCH_ID } })
    const denied = setup({ decision: { kind: 'deny', reason: 'test' } })
    await expect(denied.before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'mine' }), interceptorContext))
      .resolves.toMatchObject({ query: { ids: QUICK_FILTER_NO_MATCH_ID } })
    expect(denied.deps.runIdQuery).not.toHaveBeenCalled()
    const unbound = setup({ relationship: false })
    await expect(unbound.before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'unassigned' }), interceptorContext))
      .resolves.toMatchObject({ query: { ids: QUICK_FILTER_NO_MATCH_ID } })
  })

  it('loads the reporting reach only for My reports', async () => {
    const { before, deps } = setup()
    await before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'mine' }), interceptorContext)
    expect(deps.resolveReach).not.toHaveBeenCalled()
    await before(request({ [ACCESS_SCOPE_QUICK_FILTER_PARAM]: 'reports' }), interceptorContext)
    expect(deps.resolveReach).toHaveBeenCalledWith(container, TENANT, ME)
  })
})
