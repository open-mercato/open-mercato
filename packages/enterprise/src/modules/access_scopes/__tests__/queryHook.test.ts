/** @jest-environment node */

import { describe, it, expect } from '@jest/globals'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { createMemoryStrategy } from '@open-mercato/cache'
import {
  compileRowAccessTermsSql,
  systemAccessSubject,
  type PrincipalAccessSubject,
  type RowAccessDecision,
} from '@open-mercato/shared/lib/access'
import { EnterpriseRbacService } from '../services/enterpriseRbacService'
import { createAccessScopeQueryHook, type RowAccessRbac } from '../services/accessScopeQueryHook'
import { buildRowAccessDecision, ROW_ACCESS_DENY_REASONS, type RowAccessScope } from '../lib/rowAccess'
import type { AccessScopeEntityBindings } from '../lib/registry'
import {
  defineParentBinding,
  defineRelationshipBinding,
  defineRestrictionBinding,
  type AccessScopeParentBinding,
  type AccessScopeRestrictionBinding,
} from '../lib/declarations'
import {
  ORG_A,
  ORG_B,
  TENANT,
  assignment,
  createEm,
  createHierarchy,
  grant,
  inertDataset,
  organizations,
  roleAcl,
  user,
  userMatrix,
  type Dataset,
} from './support/rbacFixture'

const database = new Kysely<Record<string, Record<string, unknown>>>({ dialect: {
  createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
  createIntrospector: (db) => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
} })

const PRODUCT = 'catalog:catalog_product'
const VARIANT = 'catalog:catalog_product_variant'
const DEAL = 'customers:customer_deal'
const NOTE = 'customers:customer_deal_note'
const UNBOUND = 'customers:customer_person'

const TABLES: Record<string, string> = {
  [PRODUCT]: 'catalog_products',
  [VARIANT]: 'catalog_product_variants',
  [DEAL]: 'customer_deals',
  [NOTE]: 'customer_deal_notes',
  'example_supplier_links:product_supplier': 'example_product_suppliers',
}

function own<T>(binding: T): T & { moduleId: string } {
  return { ...binding, moduleId: 'test' }
}

function entityBindings(
  entityId: string,
  restrictions: AccessScopeRestrictionBinding[],
  parent: AccessScopeParentBinding | null = null,
): AccessScopeEntityBindings {
  return { entityId, restrictions: restrictions.map(own), relationship: null, parent: parent ? own(parent) : null, fields: [] }
}

const registry = new Map<string, AccessScopeEntityBindings>([
  [PRODUCT, entityBindings(PRODUCT, [
    defineRestrictionBinding({
      entityId: PRODUCT,
      dimension: 'supplier',
      via: { extensionEntityId: 'example_supplier_links:product_supplier', field: 'supplier_id', joinOn: 'product_id' },
    }),
  ])],
  [VARIANT, entityBindings(VARIANT, [], defineParentBinding({ entityId: VARIANT, parent: { entityId: PRODUCT, column: 'product_id' } }))],
  [DEAL, entityBindings(DEAL, [
    defineRestrictionBinding({ entityId: DEAL, dimension: 'territory', column: 'territory_code', nullPolicy: 'allow' }),
    defineRestrictionBinding({ entityId: DEAL, dimension: 'channel', column: 'channel_id' }),
  ])],
  [NOTE, entityBindings(NOTE, [], defineParentBinding({ entityId: NOTE, parent: { entityId: DEAL, column: 'deal_id' } }))],
])

const bindingsOf = (entityId: string) => registry.get(entityId) ?? null
const tableOf = (entityId: string) => TABLES[entityId] ?? null

function decide(entityId: string, scope: RowAccessScope | null): RowAccessDecision {
  return buildRowAccessDecision(entityId, { scope, bindingsOf, tableOf })
}

function render(decision: RowAccessDecision) {
  if (decision.kind !== 'terms') throw new Error(`[internal] expected terms, got ${decision.kind}`)
  const compiled = compileRowAccessTermsSql(decision.terms, { alias: 'root' }).compile(database)
  return { sql: compiled.sql, params: compiled.parameters }
}

const unrestrictedScope: RowAccessScope = { organizations: null, restrictions: {} }

describe('buildRowAccessDecision', () => {
  it('is unrestricted without configuration, for unbound entities and when no bound dimension is restricted', () => {
    expect(decide(DEAL, null)).toEqual({ kind: 'unrestricted' })
    expect(decide(UNBOUND, { organizations: [ORG_A], restrictions: { territory: ['north'] } })).toEqual({ kind: 'unrestricted' })
    expect(decide(DEAL, unrestrictedScope)).toEqual({ kind: 'unrestricted' })
    expect(decide(DEAL, { organizations: [ORG_A], restrictions: { supplier: ['s-1'] } })).toEqual({ kind: 'unrestricted' })
    expect(decide(NOTE, unrestrictedScope)).toEqual({ kind: 'unrestricted' })
  })

  it('denies on an empty company set even when restrictions are broad', () => {
    expect(decide(DEAL, { organizations: [], restrictions: {} }))
      .toEqual({ kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.noOrganizations })
  })

  it('denies on an empty restriction set, also through a parent', () => {
    const scope: RowAccessScope = { organizations: null, restrictions: { channel: [] } }
    expect(decide(DEAL, scope)).toEqual({ kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.emptyRestriction })
    expect(decide(NOTE, scope)).toEqual({ kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.emptyRestriction })
  })

  it('compiles column restrictions with null policies and sorted bound values', () => {
    const decision = decide(DEAL, { organizations: [ORG_A], restrictions: { territory: ['south', 'north'], channel: ['c-2', 'c-1'] } })
    expect(render(decision)).toEqual({
      sql: '("root"."channel_id" in ($1, $2) and ("root"."territory_code" in ($3, $4) or "root"."territory_code" is null))',
      params: ['c-1', 'c-2', 'north', 'south'],
    })
  })

  it('compiles a via restriction into an exists on the extension table', () => {
    expect(render(decide(PRODUCT, { organizations: null, restrictions: { supplier: ['s-1'] } }))).toEqual({
      sql: 'exists (select 1 from "example_product_suppliers" as "__ra_0" where "__ra_0"."product_id" = "root"."id" and "__ra_0"."supplier_id" in ($1))',
      params: ['s-1'],
    })
  })

  it('admits rows without an extension row for a via restriction with nullPolicy allow', () => {
    const allowing = new Map([[PRODUCT, entityBindings(PRODUCT, [
      defineRestrictionBinding({
        entityId: PRODUCT,
        dimension: 'supplier',
        via: { extensionEntityId: 'example_supplier_links:product_supplier', field: 'supplier_id', joinOn: 'product_id' },
        nullPolicy: 'allow',
      }),
    ])]])
    const decision = buildRowAccessDecision(PRODUCT, {
      scope: { organizations: null, restrictions: { supplier: ['s-1'] } },
      bindingsOf: (id) => allowing.get(id) ?? null,
      tableOf,
    })
    expect(render(decision)).toEqual({
      sql: '(exists (select 1 from "example_product_suppliers" as "__ra_0" where "__ra_0"."product_id" = "root"."id" and ("__ra_0"."supplier_id" in ($1) or "__ra_0"."supplier_id" is null)) or not (exists (select 1 from "example_product_suppliers" as "__ra_1" where "__ra_1"."product_id" = "root"."id")))',
      params: ['s-1'],
    })
  })

  it('inherits the parent decision through an exists on the parent row and keeps children without a parent', () => {
    expect(render(decide(NOTE, { organizations: null, restrictions: { channel: ['c-1'] } }))).toEqual({
      sql: '("root"."deal_id" is null or exists (select 1 from "customer_deals" as "__ra_0" where "__ra_0"."id" = "root"."deal_id" and "__ra_0"."channel_id" in ($1)))',
      params: ['c-1'],
    })
    expect(render(decide(VARIANT, { organizations: null, restrictions: { supplier: ['s-1'] } }))).toEqual({
      sql: '("root"."product_id" is null or exists (select 1 from "catalog_products" as "__ra_0" where "__ra_0"."id" = "root"."product_id" and exists (select 1 from "example_product_suppliers" as "__ra_1" where "__ra_1"."product_id" = "__ra_0"."id" and "__ra_1"."supplier_id" in ($1))))',
      params: ['s-1'],
    })
  })

  it('denies when a bound table cannot be resolved or an identifier is invalid', () => {
    const scope: RowAccessScope = { organizations: null, restrictions: { supplier: ['s-1'] } }
    expect(buildRowAccessDecision(PRODUCT, { scope, bindingsOf, tableOf: () => null }))
      .toEqual({ kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.unresolvedTable })
    const invalid = new Map([[DEAL, entityBindings(DEAL, [defineRestrictionBinding({ entityId: DEAL, dimension: 'channel', column: 'channel id' })])]])
    expect(buildRowAccessDecision(DEAL, { scope: { organizations: null, restrictions: { channel: ['c-1'] } }, bindingsOf: (id) => invalid.get(id) ?? null, tableOf }))
      .toEqual({ kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.invalidIdentifier })
  })

  it('denies a parent cycle instead of recursing', () => {
    const cyclic = new Map([
      ['a:one', entityBindings('a:one', [], defineParentBinding({ entityId: 'a:one', parent: { entityId: 'a:two', column: 'two_id' } }))],
      ['a:two', entityBindings('a:two', [], defineParentBinding({ entityId: 'a:two', parent: { entityId: 'a:one', column: 'one_id' } }))],
    ])
    expect(buildRowAccessDecision('a:one', { scope: unrestrictedScope, bindingsOf: (id) => cyclic.get(id) ?? null, tableOf: () => 'things' }))
      .toEqual({ kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.parentCycle })
  })

  it('keeps a stable fingerprint that changes with the decision', () => {
    const first = decide(DEAL, { organizations: null, restrictions: { channel: ['c-1', 'c-2'] } })
    const reordered = decide(DEAL, { organizations: null, restrictions: { channel: ['c-2', 'c-1', 'c-1'] } })
    const narrowed = decide(DEAL, { organizations: null, restrictions: { channel: ['c-1'] } })
    const otherEntity = decide(NOTE, { organizations: null, restrictions: { channel: ['c-1', 'c-2'] } })
    if (first.kind !== 'terms' || reordered.kind !== 'terms' || narrowed.kind !== 'terms' || otherEntity.kind !== 'terms') {
      throw new Error('[internal] expected terms decisions')
    }
    expect(reordered.fingerprint).toBe(first.fingerprint)
    expect(narrowed.fingerprint).not.toBe(first.fingerprint)
    expect(otherEntity.fingerprint).not.toBe(first.fingerprint)
  })
})

function principal(userId: string, requiredFeatures: string[], apiKeyId: string | null = null): PrincipalAccessSubject {
  return { kind: 'principal', userId, tenantId: TENANT, apiKeyId, requiredFeatures, effectiveOrganizationId: null }
}

function restrictedDataset(): Dataset {
  return {
    users: [user('u-buyer'), user('u-broad'), user('u-plain'), user('u-super')],
    userAcls: [],
    userRoles: [
      assignment('ua-buyer', 'u-buyer', 'r-buyer'),
      assignment('ua-broad', 'u-broad', 'r-buyer'),
      assignment('ua-plain', 'u-plain', 'r-buyer'),
      assignment('ua-super', 'u-super', 'r-super'),
    ],
    roleAcls: [roleAcl('r-buyer', ['catalog.*', 'customers.*'], [ORG_A]), roleAcl('r-super', [], null, true)],
    organizations,
    apiKeys: [
      { id: 'key-buyer', tenantId: TENANT, organizationId: null, rolesJson: ['r-buyer'], sessionUserId: 'u-buyer', expiresAt: null, deletedAt: null },
    ],
    grants: [
      grant({ subjectKind: 'role_assignment', subjectId: 'u-buyer', roleId: 'r-buyer', featurePatterns: ['catalog.*'], organizationIds: [ORG_A], restrictions: { supplier: ['s-2', 's-1'] } }),
      grant({ subjectKind: 'role_assignment', subjectId: 'u-broad', roleId: 'r-buyer', featurePatterns: ['catalog.*'], organizationIds: [ORG_A], restrictions: { supplier: ['s-1'] } }),
      grant({ subjectKind: 'role_assignment', subjectId: 'u-broad', roleId: 'r-buyer', featurePatterns: ['catalog.products.view'], organizationIds: [ORG_B], restrictions: { supplier: ['__all__'] }, replacesGeneral: true }),
      grant({ subjectKind: 'role_assignment', subjectId: 'u-super', roleId: 'r-super', restrictions: { supplier: ['s-1'] } }),
    ],
  }
}

function hookFor(data: Dataset, options: { cache?: ReturnType<typeof createMemoryStrategy> } = {}) {
  const service = new EnterpriseRbacService(createEm(data), options.cache, createHierarchy(data))
  return {
    service,
    hook: createAccessScopeQueryHook({
      resolveRbac: () => service,
      resolveTable: tableOf,
      resolveCache: () => options.cache,
      bindingsOf,
    }),
  }
}

describe('accessScopeQueryHook', () => {
  it('governs only entities with restriction or parent bindings', () => {
    const { hook } = hookFor(inertDataset())
    expect(hook.governs(DEAL)).toBe(true)
    expect(hook.governs(NOTE)).toBe(true)
    expect(hook.governs(UNBOUND)).toBe(false)
  })

  it('is inert by data: without grants every principal is unrestricted', async () => {
    const { hook } = hookFor(inertDataset(), { cache: createMemoryStrategy() })
    for (const userId of userMatrix) {
      for (const entityId of [PRODUCT, VARIANT, DEAL, NOTE, UNBOUND]) {
        await expect(hook.decide(entityId, principal(userId, ['sales.view']))).resolves.toEqual({ kind: 'unrestricted' })
      }
    }
  })

  it('is unrestricted for system subjects and super admins', async () => {
    const { hook } = hookFor(restrictedDataset())
    await expect(hook.decide(PRODUCT, systemAccessSubject(TENANT, 'indexer'))).resolves.toEqual({ kind: 'unrestricted' })
    await expect(hook.decide(PRODUCT, principal('u-super', ['catalog.products.view']))).resolves.toEqual({ kind: 'unrestricted' })
    await expect(hook.excludedIndexFields?.(PRODUCT, TENANT)).resolves.toEqual([])
  })

  it('restricts a principal with grants and clamps API keys to their owner', async () => {
    const { hook } = hookFor(restrictedDataset())
    const decision = await hook.decide(PRODUCT, principal('u-buyer', ['catalog.products.view']))
    expect(render(decision).params).toEqual([TENANT, 's-1', 's-2'])
    const viaKey = await hook.decide(PRODUCT, principal('api_key:key-buyer', ['catalog.products.view'], 'key-buyer'))
    expect(viaKey).toEqual(decision)
    await expect(hook.decide(VARIANT, principal('u-buyer', ['catalog.products.view'])))
      .resolves.toMatchObject({
        kind: 'terms',
        terms: [{ op: 'or', terms: [{ op: 'isNull', column: 'product_id' }, { op: 'exists', table: 'catalog_products' }] }],
      })
  })

  it('agrees with the feature gate when no grant covers the feature', async () => {
    const { service, hook } = hookFor(restrictedDataset())
    await expect(service.userHasAllFeatures('u-buyer', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_A })).resolves.toBe(false)
    await expect(hook.decide(DEAL, principal('u-buyer', ['customers.deals.view'])))
      .resolves.toEqual({ kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.noOrganizations })
    await expect(service.userHasAllFeatures('u-plain', ['customers.deals.view'], { tenantId: TENANT, organizationId: ORG_A })).resolves.toBe(true)
    await expect(hook.decide(DEAL, principal('u-plain', ['customers.deals.view']))).resolves.toEqual({ kind: 'unrestricted' })
  })

  it('denies when the required feature reaches no company', async () => {
    const { hook } = hookFor(restrictedDataset())
    await expect(hook.decide(PRODUCT, principal('u-buyer', ['inventory.view'])))
      .resolves.toEqual({ kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.noOrganizations })
  })

  it('never widens companies through a broad restriction', async () => {
    const { service, hook } = hookFor(restrictedDataset())
    const scope = await service.resolveRowAccessScope('u-broad', ['catalog.products.view'], { tenantId: TENANT })
    expect(scope.scope).toEqual({ organizations: [ORG_B], restrictions: {} })
    const editScope = await service.resolveRowAccessScope('u-broad', ['catalog.products.edit'], { tenantId: TENANT })
    expect(editScope.scope).toEqual({ organizations: [ORG_A], restrictions: { supplier: ['s-1'] } })
    await expect(hook.decide(PRODUCT, principal('u-broad', ['catalog.products.view', 'catalog.products.edit'])))
      .resolves.toEqual({ kind: 'deny', reason: ROW_ACCESS_DENY_REASONS.noOrganizations })
  })

  it('keeps restrictions of every grant when the route declares no features', async () => {
    const { hook } = hookFor(restrictedDataset())
    await expect(hook.decide(PRODUCT, principal('u-broad', []))).resolves.toEqual({ kind: 'unrestricted' })
    expect(render(await hook.decide(PRODUCT, principal('u-buyer', []))).params).toEqual([TENANT, 's-1', 's-2'])
  })

  it('caches decisions per subject and feature set and drops them on grant invalidation', async () => {
    const cache = createMemoryStrategy()
    const data = restrictedDataset()
    const { service } = hookFor(data, { cache })
    const calls: string[][] = []
    const rbac: RowAccessRbac = {
      resolveRowAccessScope: async (principalId, required, input) => {
        calls.push([...required])
        return service.resolveRowAccessScope(principalId, required, input)
      },
    }
    const hook = createAccessScopeQueryHook({ resolveRbac: () => rbac, resolveTable: tableOf, resolveCache: () => cache, bindingsOf })
    const subject = principal('u-buyer', ['catalog.products.view'])
    const first = await hook.decide(PRODUCT, subject)
    await expect(hook.decide(PRODUCT, subject)).resolves.toEqual(first)
    expect(calls).toHaveLength(1)
    await hook.decide(PRODUCT, principal('u-buyer', ['catalog.products.edit']))
    expect(calls).toHaveLength(2)
    data.grants[0].restrictions = { supplier: ['s-3'] }
    await service.invalidateAccessScopeCache({ userId: 'u-buyer' })
    const changed = await hook.decide(PRODUCT, subject)
    expect(calls).toHaveLength(3)
    expect(render(changed).params).toEqual([TENANT, 's-3'])
    if (first.kind !== 'terms' || changed.kind !== 'terms') throw new Error('[internal] expected terms decisions')
    expect(changed.fingerprint).not.toBe(first.fingerprint)
  })

  it('keys cached decisions by the canonical feature list', async () => {
    const cache = createMemoryStrategy()
    const setSpy = jest.spyOn(cache, 'set')
    const { hook } = hookFor(restrictedDataset(), { cache })
    const keysFor = async (features: string[]) => {
      setSpy.mockClear()
      await hook.decide(PRODUCT, principal('u-buyer', features))
      return setSpy.mock.calls.map(([key]) => key).filter((key) => key.startsWith('access_scopes:row-decision:'))
    }
    const [combined] = await keysFor(['catalog.products.view', 'catalog.products.edit'])
    expect(combined.endsWith(':["catalog.products.edit","catalog.products.view"]')).toBe(true)
    expect(await keysFor(['catalog.products.edit', 'catalog.products.view'])).toEqual([])
    const [single] = await keysFor(['catalog.products.view'])
    expect(single.endsWith(':["catalog.products.view"]')).toBe(true)
  })

  it('fails closed when the enterprise rbac service is unavailable', async () => {
    const hook = createAccessScopeQueryHook({ resolveRbac: () => ({}), resolveTable: tableOf, bindingsOf })
    await expect(hook.decide(PRODUCT, principal('u-buyer', ['catalog.products.view'])))
      .resolves.toEqual({ kind: 'deny', reason: 'access_scopes.rbac_unavailable' })
  })

  it('fails closed for principals when the registry is invalid or an entity failed its metadata check', async () => {
    const denials: Record<string, string> = { [UNBOUND]: 'access_scopes.invalid_registry', [DEAL]: 'access_scopes.invalid_binding' }
    const hook = createAccessScopeQueryHook({
      resolveRbac: () => ({}),
      resolveTable: tableOf,
      bindingsOf,
      registryDenialFor: (entityId) => denials[entityId] ?? null,
    })
    expect(hook.governs(UNBOUND)).toBe(true)
    expect(hook.governs(DEAL)).toBe(true)
    const subject = principal('u-buyer', ['customers.deals.view'])
    await expect(hook.decide(UNBOUND, subject)).resolves.toEqual({ kind: 'deny', reason: 'access_scopes.invalid_registry' })
    await expect(hook.decideWrite(DEAL, subject)).resolves.toEqual({ kind: 'deny', reason: 'access_scopes.invalid_binding' })
    await expect(hook.decide(UNBOUND, systemAccessSubject(TENANT, 'test'))).resolves.toEqual({ kind: 'unrestricted' })
  })
})

describe('grants scoped to a record type\'s own features', () => {
  const ACTIVITIES = 'customers.activities.view'
  const DEALS = 'customers.deals.view'
  const boundDeal: AccessScopeEntityBindings = {
    ...entityBindings(DEAL, [defineRestrictionBinding({ entityId: DEAL, dimension: 'channel', column: 'channel_id' })]),
    relationship: own(defineRelationshipBinding({
      entityId: DEAL,
      owner: ['owner_user_id'],
      recordFeatures: { read: DEALS, write: 'customers.deals.manage' },
    })),
  }
  const featureBindings = new Map([[DEAL, boundDeal], [NOTE, registry.get(NOTE)!]])

  function dealGrantHook(overrides: Partial<Parameters<typeof grant>[0]>, roleFeatures = [ACTIVITIES, DEALS, 'customers.deals.manage']) {
    const data: Dataset = {
      ...restrictedDataset(),
      roleAcls: [roleAcl('r-buyer', roleFeatures, null)],
      grants: [
        grant({ subjectKind: 'role_assignment', subjectId: 'u-buyer', roleId: 'r-buyer' }),
        grant({ subjectKind: 'role_assignment', subjectId: 'u-buyer', roleId: 'r-buyer', featurePatterns: ['customers.deals.*'], replacesGeneral: true, ...overrides }),
      ],
    }
    const service = new EnterpriseRbacService(createEm(data), undefined, createHierarchy(data))
    return createAccessScopeQueryHook({
      resolveRbac: () => service,
      resolveTable: tableOf,
      bindingsOf: (id) => featureBindings.get(id) ?? null,
    })
  }

  it('narrows a deal and its notes on a route that requires another feature', async () => {
    const hook = dealGrantHook({ restrictions: { channel: ['c-1'] } })
    expect(render(await hook.decide(NOTE, principal('u-buyer', [ACTIVITIES]))).params).toContain('c-1')
    expect(render(await hook.decide(DEAL, principal('u-buyer', [ACTIVITIES]))).params).toContain('c-1')
    expect(render(await hook.decide(DEAL, principal('u-buyer', [DEALS]))).params).toContain('c-1')
  })

  it('adds the companies of the deal feature to the parent only', async () => {
    const hook = dealGrantHook({ organizationIds: [ORG_A] })
    const rendered = render(await hook.decide(NOTE, principal('u-buyer', [ACTIVITIES])))
    expect(rendered.sql).toMatch(/^\("root"\."deal_id" is null or exists \(.*"__ra_0"\."organization_id" in \(/)
    expect(rendered.sql).not.toContain('"root"."organization_id"')
    expect(rendered.params).toContain(ORG_A)
  })

  it('keeps notes without a deal when the deal feature reaches no company', async () => {
    const hook = dealGrantHook({ organizationIds: [] })
    const decision = await hook.decide(NOTE, principal('u-buyer', [ACTIVITIES]))
    expect(decision).toMatchObject({ kind: 'terms', terms: [{ op: 'isNull', column: 'deal_id' }] })
  })

  it('checks the read feature of the deal before a write', async () => {
    const hook = dealGrantHook({ featurePatterns: [DEALS], restrictions: { channel: ['c-1'] } })
    expect(render(await hook.decideWrite(DEAL, principal('u-buyer', ['customers.deals.manage']))).params).toContain('c-1')
  })

  it('adds nothing for a record feature the principal does not hold', async () => {
    const hook = dealGrantHook({ restrictions: { channel: ['c-1'] } }, [ACTIVITIES])
    await expect(hook.decide(NOTE, principal('u-buyer', [ACTIVITIES]))).resolves.toEqual({ kind: 'unrestricted' })
  })

  it('lets a replacing grant decide a restriction when no feature is known', async () => {
    const data: Dataset = {
      ...restrictedDataset(),
      grants: [
        grant({ subjectKind: 'role_assignment', subjectId: 'u-buyer', roleId: 'r-buyer', restrictions: { channel: ['c-1', 'c-2'] } }),
        grant({ subjectKind: 'role_assignment', subjectId: 'u-buyer', roleId: 'r-buyer', restrictions: { channel: ['c-1'] }, replacesGeneral: true }),
      ],
    }
    expect(render(await hookFor(data).hook.decide(DEAL, principal('u-buyer', []))).params).toEqual(['c-1'])
  })
})
