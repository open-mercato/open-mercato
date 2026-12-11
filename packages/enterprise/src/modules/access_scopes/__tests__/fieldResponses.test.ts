/** @jest-environment node */

import { describe, expect, jest, test } from '@jest/globals'
import { createContainer } from 'awilix'
import { RECORD_ACCESS_META_KEY } from '@open-mercato/shared/lib/access'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { InterceptorContext, InterceptorRequest, InterceptorResponse } from '@open-mercato/shared/lib/crud/api-interceptor'
import { defineCommandBinding, defineFieldBinding, defineRoute } from '../lib/declarations'
import type { FieldPolicyRules } from '../lib/fieldAccess'
import { ACCESS_SCOPE_DEFAULT_MASK } from '../lib/fieldMasks'
import { maskChangeSet } from '../lib/fieldResponses'
import type { AccessScopeEntityBindings } from '../lib/registry'
import { createAccessScopeFieldHook } from '../services/accessScopeFieldHook'
import {
  createActionLogExportFieldBefore,
  createActionLogFieldAfter,
  createActionLogFilterFieldBefore,
  createDeclaredRouteFieldAfter,
  type FieldResponseDeps,
} from '../services/fieldResponseInterceptors'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const TENANT = '10000000-0000-4000-8000-000000000001'
const NORTH = '20000000-0000-4000-8000-000000000001'
const SOUTH = '20000000-0000-4000-8000-000000000002'
const USER = '30000000-0000-4000-8000-000000000001'
const DEAL = 'customers:customer_deal'
const DEAL_ID = '40000000-0000-4000-8000-000000000001'
const REVEAL_VALUE = `access_scopes.fields.${DEAL}.value_amount.reveal`

const dealBindings: AccessScopeEntityBindings = {
  entityId: DEAL,
  restrictions: [],
  relationship: null,
  parent: null,
  fields: [{
    ...defineFieldBinding({
      entityId: DEAL,
      fields: ['value_amount', 'probability', 'description', 'cf:margin'],
      derived: { weighted_value: { derivedFrom: ['value_amount', 'probability'] } },
    }),
    moduleId: 'access_scope_fixtures',
  }],
}

function policy(field: string, overrides: Partial<FieldPolicyRules> = {}): FieldPolicyRules {
  return { field, defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false, ...overrides }
}

function setup(policies: FieldPolicyRules[], grants: Record<string, string[] | null> = {}) {
  const loadPolicies = jest.fn(async () => policies)
  const hook = createAccessScopeFieldHook({
    resolveRbac: () => ({
      resolveFeatureOrganizationScope: async (_principal, features) => ({
        subjectId: USER,
        organizations: (features[0] ?? '') in grants ? grants[features[0] ?? ''] : [],
      }),
    }),
    loadPolicies,
    bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
  })
  const deps: FieldResponseDeps = {
    routes: () => [{ ...defineRoute({ entityId: DEAL, path: '/api/customers/deals/[id]', idParam: 'id' }), moduleId: 'access_scopes' }],
    commands: () => new Map([
      ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
    ]),
    fieldBoundEntities: () => [DEAL],
    resolveFieldAccess: (_container, entityId, tenantId, subject) => hook.resolveFieldAccess(entityId, tenantId, subject),
  }
  return { deps, loadPolicies }
}

type MaskedItem = {
  changes: Record<string, unknown>
  snapshotBefore: { deal: Record<string, unknown> }
  snapshotAfter: { deal: Record<string, unknown>; custom: Record<string, unknown> }
}

const auth = { sub: USER, userId: USER, tenantId: TENANT, orgId: NORTH } as unknown as AuthContext

function context(overrides: Partial<InterceptorContext> = {}): InterceptorContext {
  return {
    userId: USER,
    tenantId: TENANT,
    organizationId: NORTH,
    em: {} as InterceptorContext['em'],
    container: createContainer(),
    auth,
    routePattern: '/api/customers/deals/[id]',
    requireFeatures: ['customers.deals.view'],
    responseKind: 'json',
    ...overrides,
  }
}

function request(url: string, method: InterceptorRequest['method'] = 'GET'): InterceptorRequest {
  return { method, url, headers: {} }
}

function response(body: Record<string, unknown>): InterceptorResponse {
  return { statusCode: 200, body, headers: {} }
}

function dealDetail(organizationId: string | null) {
  return {
    deal: { id: DEAL_ID, organizationId, title: 'Deal', valueAmount: '1250.00', description: 'Plan' },
    customFields: { margin: '0.31', region: 'north' },
    people: [],
  }
}

function auditItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'log-1',
    commandId: 'customers.deals.update',
    resourceKind: 'customers.deal',
    resourceId: DEAL_ID,
    tenantId: TENANT,
    organizationId: NORTH,
    snapshotBefore: { deal: { id: DEAL_ID, valueAmount: '1000.00', probability: 30, title: 'Deal' }, custom: { margin: '0.20' } },
    snapshotAfter: { deal: { id: DEAL_ID, valueAmount: '1250.00', probability: 40, title: 'Deal' }, custom: { margin: '0.31' } },
    changes: {
      valueAmount: { from: '1000.00', to: '1250.00' },
      probability: { from: 30, to: 40 },
      cf_margin: { from: '0.20', to: '0.31' },
      title: { from: 'Old', to: 'Deal' },
    },
    ...overrides,
  }
}

describe('declared detail route: sibling custom fields', () => {
  test('inert by data: no stored policy leaves the response untouched', async () => {
    const { deps } = setup([])
    const after = createDeclaredRouteFieldAfter(deps)
    await expect(after(request(`http://localhost/api/customers/deals/${DEAL_ID}`), response(dealDetail(NORTH)), context())).resolves.toEqual({})
  })

  test('projects customFields with the record company and reports cf_ levels on the record', async () => {
    const { deps } = setup([policy('cf:margin'), policy('value_amount', { defaultAccess: 'hidden' })])
    const after = createDeclaredRouteFieldAfter(deps)
    const result = await after(request(`http://localhost/api/customers/deals/${DEAL_ID}`), response(dealDetail(NORTH)), context())
    expect(result.merge?.customFields).toEqual({ margin: ACCESS_SCOPE_DEFAULT_MASK, region: 'north' })
    const deal = result.merge?.deal as Record<string, unknown>
    expect(deal).not.toHaveProperty('valueAmount')
    expect(deal[RECORD_ACCESS_META_KEY]).toEqual({
      fields: { valueAmount: 'hidden', weighted_value: 'hidden', 'cf:margin': 'masked', cf_margin: 'masked' },
    })
  })

  test('a reveal grant in the record company returns the plain custom value', async () => {
    const { deps } = setup([policy('cf:margin')], { [`access_scopes.fields.${DEAL}.cf:margin.reveal`]: [NORTH] })
    const after = createDeclaredRouteFieldAfter(deps)
    const north = await after(request(`http://localhost/api/customers/deals/${DEAL_ID}`), response(dealDetail(NORTH)), context())
    expect(north.merge?.customFields).toEqual({ margin: '0.31', region: 'north' })
    const south = await after(request(`http://localhost/api/customers/deals/${DEAL_ID}`), response(dealDetail(SOUTH)), context())
    expect(south.merge?.customFields).toEqual({ margin: ACCESS_SCOPE_DEFAULT_MASK, region: 'north' })
  })

  test('ignores undeclared routes and writes', async () => {
    const { deps, loadPolicies } = setup([policy('cf:margin')])
    const after = createDeclaredRouteFieldAfter(deps)
    await expect(after(request('http://localhost/api/customers/people/1'), response(dealDetail(NORTH)), context({ routePattern: '/api/customers/people/[id]' }))).resolves.toEqual({})
    await expect(after(request(`http://localhost/api/customers/deals/${DEAL_ID}`, 'PUT'), response(dealDetail(NORTH)), context())).resolves.toEqual({})
    expect(loadPolicies).not.toHaveBeenCalled()
  })
})

describe('action log masking (record history and audit log)', () => {
  test('inert by data: entries are untouched without a stored policy', async () => {
    const { deps } = setup([])
    const after = createActionLogFieldAfter(deps)
    await expect(after(request('http://localhost/api/audit_logs/audit-logs/actions'), response({ items: [auditItem()] }), context())).resolves.toEqual({})
  })

  test('hidden fields disappear from snapshots and changes; masked fields show the mask for both values', async () => {
    const { deps } = setup([policy('probability', { defaultAccess: 'hidden' }), policy('cf:margin')])
    const after = createActionLogFieldAfter(deps)
    const result = await after(request('http://localhost/api/audit_logs/audit-logs/actions'), response({ items: [auditItem()] }), context())
    const [item] = result.merge?.items as MaskedItem[]
    expect(item.changes).toEqual({
      valueAmount: { from: '1000.00', to: '1250.00' },
      cf_margin: { from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK },
      title: { from: 'Old', to: 'Deal' },
    })
    expect(item.snapshotBefore.deal).not.toHaveProperty('probability')
    expect(item.snapshotAfter.custom).toEqual({ margin: ACCESS_SCOPE_DEFAULT_MASK })
    expect(item.snapshotAfter.deal.valueAmount).toBe('1250.00')
  })

  test('the decision follows the entry company, and an entry without one needs a tenant-wide reveal', async () => {
    const { deps } = setup([policy('value_amount')], { [REVEAL_VALUE]: [NORTH] })
    const after = createActionLogFieldAfter(deps)
    const items = [auditItem(), auditItem({ id: 'log-2', organizationId: SOUTH }), auditItem({ id: 'log-3', organizationId: null })]
    const result = await after(request('http://localhost/api/audit_logs/audit-logs/actions'), response({ items }), context())
    const [north, south, unknown] = result.merge?.items as MaskedItem[]
    expect(north.changes.valueAmount).toEqual({ from: '1000.00', to: '1250.00' })
    expect(south.changes.valueAmount).toEqual({ from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK })
    expect(unknown.changes.valueAmount).toEqual({ from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK })
    expect(unknown.snapshotAfter.deal.valueAmount).toBe(ACCESS_SCOPE_DEFAULT_MASK)
  })

  test('ties undeclared commands of the same resource kind to the record type, and leaves other kinds alone', async () => {
    const { deps } = setup([policy('value_amount', { defaultAccess: 'hidden' })])
    const after = createActionLogFieldAfter(deps)
    const items = [
      auditItem(),
      auditItem({ id: 'log-2', commandId: 'customers.deals.bulk_stage' }),
      auditItem({ id: 'log-3', commandId: 'sales.orders.update', resourceKind: 'sales.order' }),
    ]
    const result = await after(request('http://localhost/api/audit_logs/audit-logs/actions'), response({ items }), context())
    const [declared, sameKind, other] = result.merge?.items as MaskedItem[]
    expect(declared.changes).not.toHaveProperty('valueAmount')
    expect(sameKind.changes).not.toHaveProperty('valueAmount')
    expect(other.changes.valueAmount).toEqual({ from: '1000.00', to: '1250.00' })
  })

  test('a caller without a usable subject sees governed values masked', async () => {
    const { deps } = setup([policy('value_amount')], { [REVEAL_VALUE]: null })
    const after = createActionLogFieldAfter(deps)
    const result = await after(
      request('http://localhost/api/audit_logs/audit-logs/actions'),
      response({ items: [auditItem()] }),
      context({ auth: { sub: USER, tenantId: null } as unknown as AuthContext }),
    )
    const [item] = result.merge?.items as MaskedItem[]
    expect(item.changes.valueAmount).toEqual({ from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK })
  })

  test('change sets keyed by dotted paths and custom containers are masked too', () => {
    const access = {
      governed: new Map([['cf:margin', [policy('cf:margin')]], ['value_amount', [policy('value_amount', { defaultAccess: 'hidden' })]]]),
      cell: (field: string) => (field === 'cf:margin' ? { level: 'masked' as const, mask: null } : { level: 'hidden' as const, mask: null }),
    }
    expect(maskChangeSet({ 'deal.valueAmount': { from: 1, to: 2 }, 'custom.margin': { from: 'a', to: 'b' }, title: 'x' }, access, NORTH))
      .toEqual({ 'custom.margin': { from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK }, title: 'x' })
  })
})

describe('action log export guard', () => {
  test('passes without stored masked or hidden policies', async () => {
    const before = createActionLogExportFieldBefore(setup([policy('value_amount', { defaultAccess: 'read_only' })]).deps)
    await expect(before(request('http://localhost/api/audit_logs/audit-logs/actions/export'), context())).resolves.toEqual({ ok: true })
    const inert = createActionLogExportFieldBefore(setup([]).deps)
    await expect(inert(request('http://localhost/api/audit_logs/audit-logs/actions/export'), context())).resolves.toEqual({ ok: true })
  })

  test('refuses the CSV export when a field cannot be read in every company', async () => {
    const before = createActionLogExportFieldBefore(setup([policy('value_amount')], { [REVEAL_VALUE]: [NORTH] }).deps)
    await expect(before(request('http://localhost/api/audit_logs/audit-logs/actions/export'), context()))
      .resolves.toMatchObject({ ok: false, statusCode: 403, code: 'ACCESS_SCOPE_FIELD_QUERY_DENIED' })
  })

  test('allows the export to a tenant-wide reveal holder', async () => {
    const before = createActionLogExportFieldBefore(setup([policy('value_amount')], { [REVEAL_VALUE]: null }).deps)
    await expect(before(request('http://localhost/api/audit_logs/audit-logs/actions/export'), context())).resolves.toEqual({ ok: true })
  })
})

describe('action log fieldName filter guard', () => {
  const url = (fieldName: string) => `http://localhost/api/audit_logs/audit-logs/actions?fieldName=${encodeURIComponent(fieldName)}`

  test('refuses filtering by a masked or hidden field the caller cannot read everywhere', async () => {
    const before = createActionLogFilterFieldBefore(setup([policy('value_amount', { defaultAccess: 'hidden' }), policy('cf:margin')]).deps)
    await expect(before(request(url('valueAmount')), context())).resolves.toMatchObject({ ok: false, statusCode: 403, code: 'ACCESS_SCOPE_FIELD_QUERY_DENIED' })
    await expect(before(request(url('title,margin')), context())).resolves.toMatchObject({ ok: false, statusCode: 403 })
  })

  test('allows other fields, read-only policies, tenant-wide reveal holders and tenants without policies', async () => {
    await expect(createActionLogFilterFieldBefore(setup([policy('value_amount')]).deps)(request(url('title')), context())).resolves.toEqual({ ok: true })
    await expect(createActionLogFilterFieldBefore(setup([policy('value_amount', { defaultAccess: 'read_only' })]).deps)(request(url('valueAmount')), context()))
      .resolves.toEqual({ ok: true })
    await expect(createActionLogFilterFieldBefore(setup([policy('value_amount')], { [REVEAL_VALUE]: null }).deps)(request(url('valueAmount')), context()))
      .resolves.toEqual({ ok: true })
    const inert = setup([])
    await expect(createActionLogFilterFieldBefore(inert.deps)(request(url('valueAmount')), context())).resolves.toEqual({ ok: true })
    await expect(createActionLogFilterFieldBefore(inert.deps)(request('http://localhost/api/audit_logs/audit-logs/actions'), context())).resolves.toEqual({ ok: true })
  })
})
