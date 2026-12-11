/** @jest-environment node */

import { describe, expect, jest, test } from '@jest/globals'
import type { AwilixContainer } from 'awilix'
import type { PrincipalAccessSubject } from '@open-mercato/shared/lib/access'
import type { InterceptorContext, InterceptorRequest, InterceptorResponse } from '@open-mercato/shared/lib/crud/api-interceptor'
import { createAccessScopeFieldHook, type FieldAccessRbac } from '../services/accessScopeFieldHook'
import { createTimelineFieldAfter, DEAL_TIMELINE_FIELD_TARGET } from '../services/fieldResponseInterceptors'
import { eventsOfEntity, listFieldPolicyWarnings, type FieldPolicyWarningDeps } from '../services/fieldPolicyWarnings'
import { explainFieldLayer, type FieldExplainerDeps } from '../services/fieldExplainer'
import { registerAccessScopeDeclarationEntries, resetAccessScopeRegistryForTests } from '../lib/registry'
import { defineFieldBinding, defineRelationshipBinding } from '../lib/declarations'
import type { FieldPolicyRules } from '../lib/fieldAccess'
import type { AccessScopeEntityBindings } from '../lib/registry'
import fixtureAccessScopes from '../../access_scope_fixtures/data/access-scopes'

const TENANT = '10000000-0000-4000-8000-000000000001'
const NORTH = '20000000-0000-4000-8000-000000000001'
const SOUTH = '20000000-0000-4000-8000-000000000002'
const DEAL = 'customers:customer_deal'
const DEAL_A = '30000000-0000-4000-8000-000000000001'
const DEAL_B = '30000000-0000-4000-8000-000000000002'
const USER = '40000000-0000-4000-8000-000000000001'
const REVEAL_VALUE = 'access_scopes.fields.customers:customer_deal.value_amount.reveal'
const EDIT_VALUE = 'access_scopes.fields.customers:customer_deal.value_amount.edit'
const container = {} as AwilixContainer

const dealBindings: AccessScopeEntityBindings = {
  entityId: DEAL,
  restrictions: [],
  relationship: { ...defineRelationshipBinding({ entityId: DEAL, recordFeatures: { read: 'customers.deals.view', write: 'customers.deals.manage' } }), moduleId: 'access_scopes' },
  parent: null,
  fields: [{
    ...defineFieldBinding({
      entityId: DEAL,
      fields: ['value_amount', 'probability', 'description'],
      derived: { weighted_value: { derivedFrom: ['value_amount', 'probability'] } },
    }),
    moduleId: 'access_scope_fixtures',
  }],
}

function policy(field: string, overrides: Partial<FieldPolicyRules> = {}): FieldPolicyRules {
  return { field, defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false, ...overrides }
}

function hookFor(policies: FieldPolicyRules[], grants: Record<string, string[] | null> = {}) {
  const rbac: FieldAccessRbac = {
    resolveFeatureOrganizationScope: async (_principal, features) => ({
      subjectId: USER,
      organizations: features.length === 1 && features[0] in grants ? grants[features[0]] : [],
    }),
  }
  return createAccessScopeFieldHook({
    resolveRbac: () => rbac,
    loadPolicies: async () => policies,
    bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
  })
}

function timelineItem(id: string) {
  return { id, title: 'Deal', valueAmount: 1250, valueCurrency: 'EUR', probability: 40, status: 'open' }
}

function timelineBody() {
  return {
    columns: [{ index: 0, total: 2, amounts: [{ currency: 'EUR', open: 2000, weighted: 800, won: 0 }] }],
    lanes: [{
      key: 'lane-1',
      amounts: [{ currency: 'EUR', open: 2000, weighted: 800, won: 0 }],
      cells: [{ column: 0, total: 2, partial: false, items: [timelineItem(DEAL_A), timelineItem(DEAL_B)] }],
    }],
  }
}

const context = (): InterceptorContext => ({
  container,
  auth: { sub: USER, userId: USER, tenantId: TENANT, orgId: NORTH },
  tenantId: TENANT,
  requireFeatures: ['customers.deals.view'],
} as unknown as InterceptorContext)

const request = { method: 'GET', url: 'http://localhost/api/customers/deals/timeline' } as InterceptorRequest

function timelineAfter(policies: FieldPolicyRules[], grants: Record<string, string[] | null> = {}) {
  const hook = hookFor(policies, grants)
  return createTimelineFieldAfter(DEAL_TIMELINE_FIELD_TARGET, {
    resolveFieldAccess: async (_container, entityId, tenantId, subject) => hook.resolveFieldAccess(entityId, tenantId, subject),
    loadOrganizations: async () => new Map([[DEAL_A, NORTH], [DEAL_B, SOUTH]]),
  })
}

describe('deal timeline field masking', () => {
  test('nulls masked values per item company, keeps the shape and empties totals', async () => {
    const after = timelineAfter([policy('value_amount')], { [REVEAL_VALUE]: [NORTH] })
    const result = await after(request, { status: 200, body: timelineBody() } as InterceptorResponse, context())
    const lanes = (result.merge as { lanes: Array<{ amounts: unknown[]; cells: Array<{ items: Array<Record<string, unknown>> }> }> }).lanes
    const [north, south] = lanes[0].cells[0].items
    expect(north.valueAmount).toBe(1250)
    expect(north._access).toEqual({ fields: { valueAmount: 'read_only' } })
    expect(south.valueAmount).toBeNull()
    expect(south._access).toEqual({ fields: { valueAmount: 'masked' } })
    expect(south.probability).toBe(40)
    expect(lanes[0].amounts).toEqual([])
    expect((result.merge as { columns: Array<{ amounts: unknown[] }> }).columns[0].amounts).toEqual([])
  })

  test('keeps totals when the value is readable tenant-wide and masks the cell response items', async () => {
    const after = timelineAfter([policy('probability', { defaultAccess: 'hidden' })], {
      'access_scopes.fields.customers:customer_deal.probability.reveal': null,
    })
    const body = { lane: 'lane-1', column: 0, items: [timelineItem(DEAL_A)], total: 1 }
    const result = await after(request, { status: 200, body } as InterceptorResponse, context())
    const items = (result.merge as { items: Array<Record<string, unknown>> }).items
    expect(items[0].probability).toBe(40)
    expect(result.merge).not.toHaveProperty('columns')
  })

  test('changes nothing without a stored policy', async () => {
    const after = timelineAfter([])
    await expect(after(request, { status: 200, body: timelineBody() } as InterceptorResponse, context())).resolves.toEqual({})
  })
})

describe('field policy warnings', () => {
  const events = [
    { id: 'customers.deal.created', module: 'customers', entity: 'deal' },
    { id: 'customers.deal.updated', module: 'customers', entity: 'deal' },
    { id: 'customers.person.updated', module: 'customers', entity: 'person' },
  ]

  test('maps a record type to the events of its entity', () => {
    expect(eventsOfEntity(DEAL, events)).toEqual(['customers.deal.created', 'customers.deal.updated'])
    expect(eventsOfEntity('catalog:catalog_product', events)).toEqual([])
  })

  test('lists active webhooks whose subscribed events carry a record type with a stored policy', async () => {
    registerAccessScopeDeclarationEntries([{ moduleId: 'access_scope_fixtures', declarations: fixtureAccessScopes }])
    try {
      const deps: FieldPolicyWarningDeps = {
        loadPolicies: async () => [{ entityId: DEAL, field: 'value_amount' }],
        loadWebhooks: async () => [
          { id: 'wh-1', name: 'CRM sync', organizationId: NORTH, subscribedEvents: ['customers.deal.*'] },
          { id: 'wh-2', name: 'People only', organizationId: NORTH, subscribedEvents: ['customers.person.updated'] },
        ],
        declaredEvents: () => events,
      }
      await expect(listFieldPolicyWarnings(container, TENANT, deps)).resolves.toEqual({
        items: [{
          kind: 'webhook',
          id: 'wh-1',
          name: 'CRM sync',
          organizationId: NORTH,
          entityId: DEAL,
          fields: ['value_amount'],
          events: ['customers.deal.created', 'customers.deal.updated'],
        }],
        sources: { webhooks: true, notificationTemplates: false },
      })
    } finally {
      resetAccessScopeRegistryForTests()
    }
  })

  test('reports the webhooks source as unavailable without the webhooks module', async () => {
    registerAccessScopeDeclarationEntries([{ moduleId: 'access_scope_fixtures', declarations: fixtureAccessScopes }])
    try {
      const loadPolicies = jest.fn(async () => [])
      await expect(listFieldPolicyWarnings(container, TENANT, {
        loadPolicies,
        loadWebhooks: async () => null,
        declaredEvents: () => events,
      })).resolves.toEqual({ items: [], sources: { webhooks: false, notificationTemplates: false } })
      expect(loadPolicies).not.toHaveBeenCalled()
    } finally {
      resetAccessScopeRegistryForTests()
    }
  })
})

describe('checker field layer', () => {
  function explainerDeps(
    policies: FieldPolicyRules[],
    grants: Record<string, string[] | null>,
    options: { writable?: boolean | null; organizationId?: string | null } = {},
  ): FieldExplainerDeps & { subjects: PrincipalAccessSubject[] } {
    const hook = hookFor(policies, grants)
    const subjects: PrincipalAccessSubject[] = []
    return {
      subjects,
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
      resolveFieldAccess: (entityId, tenantId, subject) => {
        subjects.push(subject)
        return hook.resolveFieldAccess(entityId, tenantId, subject)
      },
      loadOrganization: async () => ({ found: true, organizationId: options.organizationId ?? NORTH }),
      canWriteRecord: async () => options.writable ?? true,
    }
  }

  const base = { tenantId: TENANT, userId: USER, recordId: null, organizationId: null, field: null }

  test('is not evaluated without a record type and not applicable for record types without field bindings', async () => {
    await expect(explainFieldLayer({ ...base, entityId: null }, explainerDeps([], {}))).resolves.toEqual({ status: 'not_evaluated' })
    await expect(explainFieldLayer({ ...base, entityId: 'catalog:catalog_product' }, explainerDeps([], {})))
      .resolves.toMatchObject({ status: 'not_applicable', items: [] })
  })

  test('is open when no policy is stored', async () => {
    await expect(explainFieldLayer({ ...base, entityId: DEAL }, explainerDeps([], {}))).resolves.toMatchObject({ status: 'open' })
  })

  test('explains each governed field in the record company with the reason and unlock reach', async () => {
    const deps = explainerDeps(
      [policy('value_amount'), policy('description', { defaultAccess: 'read_only' })],
      { [REVEAL_VALUE]: [NORTH], [EDIT_VALUE]: [SOUTH] },
    )
    const layer = await explainFieldLayer({ ...base, entityId: DEAL, recordId: DEAL_A }, deps)
    expect(deps.subjects[0]).toMatchObject({ userId: USER, requiredFeatures: ['customers.deals.view'] })
    expect(layer).toMatchObject({ status: 'restricted', organizationId: NORTH, recordFound: true })
    const items = (layer as { items: Array<Record<string, unknown>> }).items
    expect(items.map((item) => [item.field, item.level, item.reason])).toEqual([
      ['description', 'read_only', 'policy'],
      ['value_amount', 'read_only', 'reveal_feature'],
      ['weighted_value', 'read_only', 'derived'],
    ])
    const value = items.find((item) => item.field === 'value_amount')
    expect(value).toMatchObject({ reveal: { organizationIds: [NORTH] }, edit: { organizationIds: [SOUTH] }, derivedFrom: null })
    expect(items.find((item) => item.field === 'weighted_value')).toMatchObject({ derivedFrom: ['value_amount'], policyFields: ['value_amount'] })
  })

  test('reports reveal-requires-action and records the user cannot change', async () => {
    const requiresAction = await explainFieldLayer(
      { ...base, entityId: DEAL, recordId: DEAL_A, field: 'valueAmount' },
      explainerDeps([policy('value_amount', { revealRequiresAction: true })], { [REVEAL_VALUE]: null }),
    )
    expect((requiresAction as { items: unknown[] }).items).toEqual([expect.objectContaining({ field: 'value_amount', level: 'masked', reason: 'requires_action' })])
    const readOnly = await explainFieldLayer(
      { ...base, entityId: DEAL, recordId: DEAL_A, field: 'value_amount' },
      explainerDeps([policy('value_amount')], { [REVEAL_VALUE]: null, [EDIT_VALUE]: null }, { writable: false }),
    )
    expect((readOnly as { items: unknown[] }).items).toEqual([expect.objectContaining({ level: 'read_only', reason: 'record_read_only' })])
  })
})
