/** @jest-environment node */

import { afterEach, describe, expect, it } from '@jest/globals'
import path from 'node:path'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import {
  compileRowAccessTermsSql,
  type PrincipalAccessSubject,
  type RowAccessDecision,
} from '@open-mercato/shared/lib/access'
import { createAccessScopeQueryHook, type RowAccessRbac } from '../services/accessScopeQueryHook'
import {
  defineDimension,
  defineParentBinding,
  defineRelationshipBinding,
  defineRestrictionBinding,
  type AccessScopeDeclarationEntry,
  type AccessScopeDeclarations,
} from '../lib/declarations'
import { registerAccessScopeDeclarationEntries, resetAccessScopeRegistryForTests } from '../lib/registry'
import type { RowAccessScope } from '../lib/rowAccess'
import { presetToRule, type VisibilityPolicyRules } from '../lib/visibility'
import accessScopes from '../data/access-scopes'
import fixtureAccessScopes from '../../access_scope_fixtures/data/access-scopes'
import { collectCoverageSources, findUnboundIndexedChildren } from './support/accessScopeCoverage'

const database = new Kysely<Record<string, Record<string, unknown>>>({ dialect: {
  createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
  createIntrospector: (db) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
} })

const REPO_ROOT = path.resolve(__dirname, '../../../../../..')
const TENANT = '10000000-0000-4000-8000-000000000001'
const ORG_A = '20000000-0000-4000-8000-000000000001'
const ME = '30000000-0000-4000-8000-000000000001'

const MESSAGE = 'messages:message'
const SALES_NOTE = 'sales:sales_note'
const SALES_ADDRESS = 'sales:sales_document_address'
const SALES_ORDER = 'sales:sales_order'
const SALES_QUOTE = 'sales:sales_quote'
const SEARCH_CHILDREN = [MESSAGE, SALES_NOTE, SALES_ADDRESS] as const
const DEAL = 'customers:customer_deal'
const DEAL_NOTE = 'customers:customer_comment'
const CHANNEL_DIMENSION = 'test_sales_channel'

const TABLES: Record<string, string> = {
  [DEAL]: 'customer_deals',
  [DEAL_NOTE]: 'customer_comments',
  [SALES_ORDER]: 'sales_orders',
  [SALES_QUOTE]: 'sales_quotes',
  [SALES_NOTE]: 'sales_notes',
  [SALES_ADDRESS]: 'sales_document_addresses',
  [MESSAGE]: 'messages',
}

const salesDocumentDeclarations: AccessScopeDeclarations = {
  dimensions: [
    defineDimension({
      code: CHANNEL_DIMENSION,
      labelKey: 'test.dimensions.salesChannel',
      valueSource: { kind: 'static', values: [{ value: 'channel-a', labelKey: 'test.a' }, { value: 'channel-b', labelKey: 'test.b' }] },
    }),
  ],
  bindings: [
    defineRestrictionBinding({ entityId: SALES_ORDER, dimension: CHANNEL_DIMENSION, column: 'channel_id' }),
    defineRelationshipBinding({ entityId: SALES_ORDER, owner: ['owner_user_id'] }),
    defineParentBinding({ entityId: SALES_NOTE, parent: { entityId: SALES_ORDER, column: 'order_id' } }),
    defineParentBinding({ entityId: SALES_ADDRESS, parent: { entityId: SALES_ORDER, column: 'order_id' } }),
  ],
}

const moduleEntries: AccessScopeDeclarationEntry[] = [
  { moduleId: 'access_scopes', declarations: accessScopes },
  { moduleId: 'access_scope_fixtures', declarations: fixtureAccessScopes },
]

function principal(requiredFeatures: string[]): PrincipalAccessSubject {
  return { kind: 'principal', userId: ME, tenantId: TENANT, apiKeyId: null, requiredFeatures, effectiveOrganizationId: null }
}

function rbacWith(scope: RowAccessScope | null, broadOrganizations: string[] | null = []): RowAccessRbac {
  return {
    resolveRowAccessScope: async () => ({ subjectId: ME, scope }),
    resolveRelationshipBroadScope: async () => ({ subjectId: ME, organizations: broadOrganizations }),
  }
}

function hookFor(rbac: RowAccessRbac, policies: Record<string, VisibilityPolicyRules> = {}) {
  return createAccessScopeQueryHook({
    resolveRbac: () => rbac,
    resolveTable: (entityId) => TABLES[entityId] ?? null,
    resolvePolicy: async (_tenantId, entityId) => policies[entityId] ?? null,
  })
}

function render(decision: RowAccessDecision) {
  if (decision.kind !== 'terms') throw new Error(`[internal] expected terms, got ${decision.kind}`)
  const compiled = compileRowAccessTermsSql(decision.terms, { alias: 'root' }).compile(database)
  return { sql: compiled.sql, params: compiled.parameters }
}

const restrictedScope: RowAccessScope = { organizations: [ORG_A], restrictions: { [CHANNEL_DIMENSION]: ['channel-a'], sales_pipeline: ['pipeline-a'] } }
const ownOnly: VisibilityPolicyRules = { read: presetToRule('own'), write: presetToRule('own') }

afterEach(() => resetAccessScopeRegistryForTests())

describe('search child entity types with the module declarations', () => {
  it('leave messages, sales notes and sales document addresses ungoverned, so search keeps the OSS row authorization', async () => {
    registerAccessScopeDeclarationEntries(moduleEntries)
    const hook = hookFor(rbacWith(restrictedScope), { [DEAL]: ownOnly })
    for (const entityId of SEARCH_CHILDREN) {
      expect(hook.governs(entityId)).toBe(false)
      await expect(hook.decide(entityId, principal(['sales.orders.view', 'messages.view']))).resolves.toEqual({ kind: 'unrestricted' })
    }
    expect(hook.governs(DEAL_NOTE)).toBe(true)
    expect((await hook.decide(DEAL_NOTE, principal(['customers.deals.view']))).kind).toBe('terms')
  })

  it('keep the coverage guard green today and flag the sales children once a sales document is bound', () => {
    const sources = collectCoverageSources(REPO_ROOT)
    const exemptions = { routes: {}, commands: {}, children: {} }
    const unbound = findUnboundIndexedChildren({ ...sources, entries: moduleEntries, exemptions })
    expect(unbound.filter((entry) => SEARCH_CHILDREN.some((child) => entry.startsWith(`${child} `)))).toEqual([])

    const orderBound = findUnboundIndexedChildren({
      ...sources,
      entries: [...moduleEntries, { moduleId: 'sales', declarations: { ...salesDocumentDeclarations, bindings: salesDocumentDeclarations.bindings?.slice(0, 2) } }],
      exemptions,
    })
    expect(orderBound).toEqual(expect.arrayContaining([
      `${SALES_ADDRESS} is an indexed child of ${SALES_ORDER}`,
      `${SALES_NOTE} is an indexed child of ${SALES_ORDER}`,
    ]))

    const childrenBound = findUnboundIndexedChildren({
      ...sources,
      entries: [...moduleEntries, { moduleId: 'sales', declarations: salesDocumentDeclarations }],
      exemptions,
    })
    expect(childrenBound.filter((entry) => entry.startsWith(`${SALES_NOTE} `) || entry.startsWith(`${SALES_ADDRESS} `))).toEqual([])
  })
})

describe('search child entity types once their sales document is bound', () => {
  function registerSalesBindings() {
    registerAccessScopeDeclarationEntries([...moduleEntries, { moduleId: 'sales', declarations: salesDocumentDeclarations }])
  }

  it('govern the children through their parent binding', () => {
    registerSalesBindings()
    const hook = hookFor(rbacWith(null))
    expect(hook.governs(SALES_NOTE)).toBe(true)
    expect(hook.governs(SALES_ADDRESS)).toBe(true)
    expect(hook.governs(MESSAGE)).toBe(false)
  })

  it('are inert by data: no restriction and no visibility policy leave the children unrestricted', async () => {
    registerSalesBindings()
    const hook = hookFor(rbacWith({ organizations: null, restrictions: {} }))
    for (const entityId of [SALES_ORDER, SALES_NOTE, SALES_ADDRESS]) {
      await expect(hook.decide(entityId, principal(['sales.orders.view']))).resolves.toEqual({ kind: 'unrestricted' })
    }
  })

  it('narrow the child search query by the parent restriction terms', async () => {
    registerSalesBindings()
    const hook = hookFor(rbacWith(restrictedScope))
    for (const entityId of [SALES_NOTE, SALES_ADDRESS]) {
      expect(render(await hook.decide(entityId, principal(['sales.orders.view'])))).toEqual({
        sql: '("root"."order_id" is null or exists (select 1 from "sales_orders" as "__ra_0" where "__ra_0"."id" = "root"."order_id" and "__ra_0"."channel_id" in ($1)))',
        params: ['channel-a'],
      })
    }
  })

  it('hide the child of an out-of-scope parent through the parent relationship rule', async () => {
    registerSalesBindings()
    const hook = hookFor(rbacWith({ organizations: null, restrictions: {} }), { [SALES_ORDER]: ownOnly })
    expect(render(await hook.decide(SALES_NOTE, principal(['sales.orders.view'])))).toEqual({
      sql: '("root"."order_id" is null or exists (select 1 from "sales_orders" as "__ra_0" where "__ra_0"."id" = "root"."order_id" and "__ra_0"."owner_user_id" = $1))',
      params: [ME],
    })
    const broad = hookFor(rbacWith({ organizations: null, restrictions: {} }, null), { [SALES_ORDER]: ownOnly })
    await expect(broad.decide(SALES_NOTE, principal(['sales.orders.view']))).resolves.toEqual({ kind: 'unrestricted' })
  })

  it('exclude every child when the parent is unreadable', async () => {
    registerSalesBindings()
    const emptyRestriction = hookFor(rbacWith({ organizations: null, restrictions: { [CHANNEL_DIMENSION]: [] } }))
    const noCompanies = hookFor(rbacWith({ organizations: [], restrictions: {} }))
    for (const hook of [emptyRestriction, noCompanies]) {
      for (const entityId of [SALES_ORDER, SALES_NOTE, SALES_ADDRESS]) {
        expect((await hook.decide(entityId, principal(['sales.orders.view']))).kind).toBe('deny')
      }
    }
  })

  it('deny the child when the parent table cannot be resolved instead of widening', async () => {
    registerSalesBindings()
    const hook = createAccessScopeQueryHook({
      resolveRbac: () => rbacWith(restrictedScope),
      resolveTable: (entityId) => (entityId === SALES_ORDER ? null : TABLES[entityId] ?? null),
    })
    expect((await hook.decide(SALES_NOTE, principal(['sales.orders.view']))).kind).toBe('deny')
  })
})
