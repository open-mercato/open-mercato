/** @jest-environment node */

import { describe, it, expect, jest } from '@jest/globals'
import type { AwilixContainer } from 'awilix'
import type { RowAccessTerm } from '@open-mercato/shared/lib/access'
import { accessScopeEffectiveAccessRelationshipLayerSchema } from '../data/validators'
import type { AccessScopeRelationshipBinding } from '../lib/declarations'
import type { AccessScopeEntityBindings } from '../lib/registry'
import { presetToRule, type VisibilityPolicyRules } from '../lib/visibility'
import {
  buildRecordRelationTerms,
  createRelationshipExplainerDeps,
  explainRecordShares,
  explainRelationshipLayer,
  relationshipAllows,
  type RelationshipExplainerDeps,
} from '../services/relationshipExplainer'
import { createFieldExplainerDeps } from '../services/fieldExplainer'

const TENANT = '10000000-0000-4000-8000-000000000001'
const USER = '30000000-0000-4000-8000-000000000001'
const RECORD = '40000000-0000-4000-8000-000000000001'
const ORG_A = '20000000-0000-4000-8000-0000000000a1'
const DEAL = 'customers:customer_deal'
const PRODUCT = 'catalog:catalog_product'

const dealBinding: AccessScopeRelationshipBinding = {
  kind: 'relationship',
  entityId: DEAL,
  owner: ['owner_user_id'],
  team: { kind: 'owner_team' },
  hierarchy: true,
  broadGrant: { read: 'customers.deals.view_all', write: 'customers.deals.modify_all' },
  mode: 'required',
}

const productBinding: AccessScopeRelationshipBinding = {
  kind: 'relationship',
  entityId: PRODUCT,
  team: { kind: 'assignments' },
  hierarchy: true,
  mode: 'required',
}

const tables: Record<string, string> = {
  [DEAL]: 'customer_deals',
  [PRODUCT]: 'catalog_products',
  'staff:staff_team_member': 'staff_team_members',
  'access_scopes:access_scope_record_assignment': 'access_scope_record_assignments',
  'access_scopes:access_scope_reporting_closure': 'access_scope_reporting_closure',
}

function bindings(binding: AccessScopeRelationshipBinding): AccessScopeEntityBindings {
  return { entityId: binding.entityId, restrictions: [], parent: null, relationship: binding } as unknown as AccessScopeEntityBindings
}

function policy(read: Parameters<typeof presetToRule>[0], write = read): VisibilityPolicyRules {
  return { read: presetToRule(read), write: presetToRule(write) }
}

function createDeps(overrides: Partial<RelationshipExplainerDeps> = {}): RelationshipExplainerDeps {
  return {
    bindingsOf: (entityId) => (entityId === DEAL ? bindings(dealBinding) : entityId === PRODUCT ? bindings(productBinding) : null),
    tableOf: (entityId) => tables[entityId] ?? null,
    loadPolicy: async () => policy('own_team', 'own'),
    resolveBroadScope: async () => [],
    readCaps: async () => ({ depth: 3, reach: 10 }),
    loadReach: async () => ({ depthCap: 3, cappedDescendantIds: null }),
    countTeamMembers: async () => 4,
    countSubordinates: async () => 7,
    loadRecordShares: async () => [],
    matchRecord: async () => ({ found: true, organizationId: ORG_A, matches: [] }),
    ...overrides,
  }
}

const parse = (value: unknown) => accessScopeEffectiveAccessRelationshipLayerSchema.parse(value)

describe('checker relationship layer', () => {
  it('stays not evaluated without a record type and is not applicable for unbound types', async () => {
    expect(await explainRelationshipLayer({ tenantId: TENANT, userId: USER }, createDeps())).toEqual({ status: 'not_evaluated' })
    const unbound = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: 'sales:sales_order' }, createDeps()))
    expect(unbound).toMatchObject({ status: 'not_applicable', entityId: 'sales:sales_order', policy: null, reach: null })
  })

  it('reports the presets, the broad grants, and the team and subordinate reach', async () => {
    const layer = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL }, createDeps({
      resolveBroadScope: async (_userId, feature) => (feature === 'customers.deals.view_all' ? [ORG_A] : []),
    })))
    expect(layer).toEqual({
      status: 'restricted',
      entityId: DEAL,
      policy: { readPreset: 'own_team', writePreset: 'own', configured: true },
      sources: { owner: true, assignee: false, team: true, hierarchy: true, assignments: false, sharing: false },
      broadGrant: {
        read: { feature: 'customers.deals.view_all', scope: 'some', organizationIds: [ORG_A] },
        write: { feature: 'customers.deals.modify_all', scope: 'none', organizationIds: [] },
      },
      reach: { team: 4, subordinates: 7, subordinatesTotal: 7, depthCap: 3, reachCap: 10, overReachCap: false },
      record: null,
    })
  })

  it('caps the subordinate count and flags a manager over the reach cap', async () => {
    const layer = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL }, createDeps({
      countSubordinates: async () => 42,
    })))
    expect(layer).toMatchObject({ reach: { subordinates: 10, subordinatesTotal: 42, overReachCap: true } })
  })

  it('is open without a stored policy and bypassed by a broad grant held everywhere', async () => {
    const open = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL }, createDeps({ loadPolicy: async () => null })))
    expect(open).toMatchObject({ status: 'open', policy: { readPreset: 'open', writePreset: 'open', configured: false } })
    const bypassed = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL }, createDeps({
      resolveBroadScope: async () => null,
    })))
    expect(bypassed).toMatchObject({ status: 'bypassed', broadGrant: { read: { scope: 'everywhere' }, write: { scope: 'everywhere' } } })
  })

  it('classifies a record and evaluates read and write separately', async () => {
    const matchRecord = jest.fn<RelationshipExplainerDeps['matchRecord']>(async () => ({
      found: true,
      organizationId: ORG_A,
      matches: ['subordinate', 'team'],
    }))
    const layer = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL, recordId: RECORD }, createDeps({ matchRecord })))
    expect(layer).toMatchObject({
      record: { recordId: RECORD, found: true, relation: 'team', matches: ['team', 'subordinate'], read: true, write: false },
    })
    const call = matchRecord.mock.calls[0][0]
    expect(call.table).toBe('customer_deals')
    expect(call.terms.map((entry) => entry.relation)).toEqual(['own', 'team', 'subordinate'])
  })

  it('reports a missing record and a record without any relationship', async () => {
    const missing = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL, recordId: RECORD }, createDeps({
      matchRecord: async () => ({ found: false, organizationId: null, matches: [] }),
    })))
    expect(missing).toMatchObject({ record: { found: false, relation: null, read: null, write: null } })
    const none = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL, recordId: RECORD }, createDeps()))
    expect(none).toMatchObject({ record: { found: true, relation: 'none', read: false, write: false } })
  })

  it('splits owner and assignee assignments for assignment-sourced record types', () => {
    const terms = buildRecordRelationTerms(PRODUCT, productBinding, { tenantId: TENANT, userId: USER }, (entityId) => tables[entityId] ?? null)
    expect(terms.map((entry) => entry.relation)).toEqual(['own', 'assigned', 'team', 'subordinate'])
    const relationOf = (term: RowAccessTerm) => {
      const inner = term.op === 'or' ? term.terms[0] : term
      if (inner.op !== 'exists') return null
      const relation = inner.where.find((entry) => entry.op === 'eq' && entry.column === 'relation')
      return relation && relation.op === 'eq' ? relation.value : null
    }
    expect(relationOf(terms[0].term)).toBe('owner')
    expect(relationOf(terms[1].term)).toBe('assignee')
  })

  it('lets a broad grant in the record company allow the rule', () => {
    const rule = presetToRule('own')
    const some = { feature: 'customers.deals.view_all', scope: 'some' as const, organizationIds: [ORG_A] }
    const none = { feature: 'customers.deals.view_all', scope: 'none' as const, organizationIds: [] }
    expect(relationshipAllows(rule, some, { organizationId: ORG_A, matches: [] })).toBe(true)
    expect(relationshipAllows(rule, none, { organizationId: ORG_A, matches: [] })).toBe(false)
    expect(relationshipAllows(rule, none, { organizationId: ORG_A, matches: ['assigned'] })).toBe(true)
    expect(relationshipAllows(presetToRule('own_team'), none, { organizationId: null, matches: ['team'] })).toBe(true)
    expect(relationshipAllows(presetToRule('open'), none, { organizationId: null, matches: [] })).toBe(true)
  })
})

describe('checker shares layer', () => {
  const SHARE_A = '50000000-0000-4000-8000-00000000000a'
  const SHARE_B = '50000000-0000-4000-8000-00000000000b'
  const TEAM = '60000000-0000-4000-8000-000000000001'
  const ROLE = '70000000-0000-4000-8000-000000000001'
  const sharingDeal: AccessScopeRelationshipBinding = { ...dealBinding, sharing: true }
  const sharingDeps = (overrides: Partial<RelationshipExplainerDeps> = {}) => createDeps({
    bindingsOf: (entityId) => (entityId === DEAL ? bindings(sharingDeal) : null),
    ...overrides,
  })

  it('lists the shares that reach the user and says a share is what admits read and edit', async () => {
    const loadRecordShares = jest.fn<RelationshipExplainerDeps['loadRecordShares']>(async () => [
      { shareId: SHARE_B, granteeKind: 'role', granteeId: ROLE, granteeLabel: 'Sales', access: 'read' },
      { shareId: SHARE_A, granteeKind: 'team', granteeId: TEAM, granteeLabel: 'North', access: 'edit' },
    ])
    const layer = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL, recordId: RECORD }, sharingDeps({ loadRecordShares })))
    expect(loadRecordShares).toHaveBeenCalledWith({ tenantId: TENANT, entityId: DEAL, recordId: RECORD, userId: USER })
    expect(layer).toMatchObject({
      sources: { sharing: true },
      record: {
        relation: 'none',
        read: true,
        write: true,
        shares: {
          items: [
            { shareId: SHARE_A, granteeKind: 'team', granteeLabel: 'North', access: 'edit' },
            { shareId: SHARE_B, granteeKind: 'role', granteeLabel: 'Sales', access: 'read' },
          ],
          admitsRead: true,
          admitsWrite: true,
        },
      },
    })
  })

  it('admits read but not edit through a read share, and reports an empty list', async () => {
    const readOnly = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL, recordId: RECORD }, sharingDeps({
      loadRecordShares: async () => [{ shareId: SHARE_A, granteeKind: 'user', granteeId: USER, granteeLabel: null, access: 'read' }],
    })))
    expect(readOnly).toMatchObject({ record: { read: true, write: false, shares: { admitsRead: true, admitsWrite: false } } })
    const none = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL, recordId: RECORD }, sharingDeps()))
    expect(none).toMatchObject({ record: { read: false, write: false, shares: { items: [], admitsRead: false, admitsWrite: false } } })
  })

  it('does not credit a share when another rule already admits the access, or when the rule is open', () => {
    const share = { shareId: SHARE_A, granteeKind: 'user' as const, granteeId: USER, granteeLabel: null, access: 'edit' as const }
    const owned = explainRecordShares(policy('own'), { read: true, write: true }, [share])
    expect(owned.shares).toMatchObject({ admitsRead: false, admitsWrite: false })
    const open = explainRecordShares(policy('open'), { read: true, write: true }, [share])
    expect(open).toMatchObject({ read: true, write: true, shares: { admitsRead: false, admitsWrite: false } })
  })

  it('skips the share lookup for record types without sharing and for missing records', async () => {
    const loadRecordShares = jest.fn<RelationshipExplainerDeps['loadRecordShares']>(async () => [])
    const plain = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL, recordId: RECORD }, createDeps({ loadRecordShares })))
    expect(plain).toMatchObject({ record: { shares: null } })
    const missing = parse(await explainRelationshipLayer({ tenantId: TENANT, userId: USER, entityId: DEAL, recordId: RECORD }, sharingDeps({
      loadRecordShares,
      matchRecord: async () => ({ found: false, organizationId: null, matches: [] }),
    })))
    expect(missing).toMatchObject({ record: { found: false, shares: null } })
    expect(loadRecordShares).not.toHaveBeenCalled()
  })
})

describe('checker input scope', () => {
  const ORG_B = '20000000-0000-4000-8000-0000000000b1'

  it('reports broad-grant companies only inside the caller scope', async () => {
    const layer = parse(await explainRelationshipLayer({
      tenantId: TENANT,
      userId: USER,
      entityId: DEAL,
      recordId: RECORD,
      callerOrganizationIds: [ORG_A],
    }, createDeps({ resolveBroadScope: async (_userId, feature) => (feature === 'customers.deals.view_all' ? [ORG_A, ORG_B] : [ORG_B]) })))
    expect(layer).toMatchObject({
      broadGrant: {
        read: { scope: 'some', organizationIds: [ORG_A] },
        write: { scope: 'none', organizationIds: [] },
      },
      record: { read: true, write: false },
    })
  })

  it('reports a record id that is not a uuid as not found without querying', async () => {
    const getKysely = jest.fn()
    const em = { fork: () => em, getKysely, getMetadata: () => ({ find: () => undefined }) }
    const deps = createRelationshipExplainerDeps({ resolve: () => em } as unknown as AwilixContainer)
    await expect(deps.matchRecord({ table: 'customer_deals', tenantId: TENANT, recordId: 'abc', terms: [] }))
      .resolves.toEqual({ found: false, organizationId: null, matches: [] })
    const fieldDeps = createFieldExplainerDeps({ resolve: () => em } as unknown as AwilixContainer)
    await expect(fieldDeps.loadOrganization(DEAL, 'abc', TENANT)).resolves.toEqual({ found: false, organizationId: null })
    expect(getKysely).not.toHaveBeenCalled()
  })
})
