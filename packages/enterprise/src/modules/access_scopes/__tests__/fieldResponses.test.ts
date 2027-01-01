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
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import {
  ACTION_LOG_REDACTION_FAILED_CODE,
  redactActionLogEntries,
  registerActionLogRedactor,
  type ActionLogRedactorContext,
} from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createActionLogFieldRedactor, redactorSubject } from '../services/actionLogFieldRedactor'
import {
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
    fieldBoundEntities: () => [DEAL],
    resolveFieldAccess: (_container, entityId, tenantId, subject) => hook.resolveFieldAccess(entityId, tenantId, subject),
  }
  const redactor = createActionLogFieldRedactor({
    commands: () => new Map([
      ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
    ]),
    resolveFieldAccess: deps.resolveFieldAccess,
  })
  return { deps, loadPolicies, redactor }
}

type MaskedItem = {
  changesJson: Record<string, unknown>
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
    changesJson: {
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
      fields: { value_amount: 'hidden', valueAmount: 'hidden', weighted_value: 'hidden', weightedValue: 'hidden', 'cf:margin': 'masked', cf_margin: 'masked' },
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

  test('the detail record reports a derived field as read-only where its sources are editable', async () => {
    const { deps } = setup([policy('value_amount')], {
      [`access_scopes.fields.${DEAL}.value_amount.reveal`]: null,
      [`access_scopes.fields.${DEAL}.value_amount.edit`]: null,
    })
    const after = createDeclaredRouteFieldAfter(deps)
    const result = await after(request(`http://localhost/api/customers/deals/${DEAL_ID}`), response(dealDetail(NORTH)), context())
    const deal = result.merge?.deal as Record<string, unknown>
    expect(deal.valueAmount).toBe('1250.00')
    expect(deal[RECORD_ACCESS_META_KEY]).toEqual({ fields: { value_amount: 'editable', valueAmount: 'editable', weighted_value: 'read_only', weightedValue: 'read_only' } })
  })

  test('a flat detail body is the record itself and is replaced, so hidden keys disappear', async () => {
    const { deps } = setup([policy('value_amount', { defaultAccess: 'hidden' }), policy('cf:margin')])
    const after = createDeclaredRouteFieldAfter(deps)
    const flat = { id: DEAL_ID, organizationId: NORTH, title: 'Deal', valueAmount: '1250.00', cf_margin: '0.31', customValues: { margin: '0.31' } }
    const result = await after(request(`http://localhost/api/customers/deals/${DEAL_ID}`), response(flat), context())
    expect(result.merge).toBeUndefined()
    expect(result.replace).toMatchObject({ id: DEAL_ID, title: 'Deal', cf_margin: ACCESS_SCOPE_DEFAULT_MASK, customValues: { margin: ACCESS_SCOPE_DEFAULT_MASK } })
    expect(result.replace).not.toHaveProperty('valueAmount')
  })

  test('ignores undeclared routes and writes', async () => {
    const { deps, loadPolicies } = setup([policy('cf:margin')])
    const after = createDeclaredRouteFieldAfter(deps)
    await expect(after(request('http://localhost/api/customers/people/1'), response(dealDetail(NORTH)), context({ routePattern: '/api/customers/people/[id]' }))).resolves.toEqual({})
    await expect(after(request(`http://localhost/api/customers/deals/${DEAL_ID}`, 'PUT'), response(dealDetail(NORTH)), context())).resolves.toEqual({})
    expect(loadPolicies).not.toHaveBeenCalled()
  })
})

const redactorContext = (overrides: Partial<ActionLogRedactorContext> = {}): ActionLogRedactorContext => ({
  container: createContainer(),
  em: {} as ActionLogRedactorContext['em'],
  tenantId: TENANT,
  organizationId: NORTH,
  viewerUserId: USER,
  ...overrides,
})

const asEntries = (items: Record<string, unknown>[]) => items as unknown as ActionLog[]
const asMasked = (entries: ActionLog[]) => entries as unknown as MaskedItem[]

describe('action log redactor (audit-log list, export and record history)', () => {
  test('inert by data: without a stored policy the input array is returned untouched', async () => {
    const { redactor } = setup([])
    const entries = asEntries([auditItem()])
    await expect(redactor.redact(entries, redactorContext())).resolves.toBe(entries)
  })

  test('entries of record types without declared commands are returned as they are, without loading policies', async () => {
    const { redactor, loadPolicies } = setup([policy('value_amount', { defaultAccess: 'hidden' })])
    const entries = asEntries([auditItem({ commandId: 'sales.orders.update', resourceKind: 'sales.order' })])
    await expect(redactor.redact(entries, redactorContext())).resolves.toBe(entries)
    await expect(redactor.redact([], redactorContext())).resolves.toEqual([])
    expect(loadPolicies).not.toHaveBeenCalled()
  })

  test('hidden fields disappear from snapshots and changes; masked fields show the mask for both values', async () => {
    const { redactor } = setup([policy('probability', { defaultAccess: 'hidden' }), policy('cf:margin')])
    const [item] = asMasked(await redactor.redact(asEntries([auditItem()]), redactorContext()))
    expect(item.changesJson).toEqual({
      valueAmount: { from: '1000.00', to: '1250.00' },
      cf_margin: { from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK },
      title: { from: 'Old', to: 'Deal' },
    })
    expect(item.snapshotBefore.deal).not.toHaveProperty('probability')
    expect(item.snapshotAfter.custom).toEqual({ margin: ACCESS_SCOPE_DEFAULT_MASK })
    expect(item.snapshotAfter.deal.valueAmount).toBe('1250.00')
  })

  test('redacting already redacted entries changes nothing (no double masking)', async () => {
    const { redactor } = setup([policy('probability', { defaultAccess: 'hidden' }), policy('value_amount', { maskRule: { kind: 'keep_last', count: 2 } })])
    const once = await redactor.redact(asEntries([auditItem()]), redactorContext())
    const twice = await redactor.redact(once, redactorContext())
    expect(twice).toEqual(once)
  })

  test('the decision follows the entry company, and an entry without one needs a tenant-wide reveal', async () => {
    const { redactor } = setup([policy('value_amount')], { [REVEAL_VALUE]: [NORTH] })
    const entries = asEntries([auditItem(), auditItem({ id: 'log-2', organizationId: SOUTH }), auditItem({ id: 'log-3', organizationId: null })])
    const [north, south, unknown] = asMasked(await redactor.redact(entries, redactorContext()))
    expect(north.changesJson.valueAmount).toEqual({ from: '1000.00', to: '1250.00' })
    expect(south.changesJson.valueAmount).toEqual({ from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK })
    expect(unknown.changesJson.valueAmount).toEqual({ from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK })
    expect(unknown.snapshotAfter.deal.valueAmount).toBe(ACCESS_SCOPE_DEFAULT_MASK)
  })

  test('ties undeclared commands of the same resource kind to the record type, and leaves other kinds alone', async () => {
    const { redactor } = setup([policy('value_amount', { defaultAccess: 'hidden' })])
    const other = auditItem({ id: 'log-3', commandId: 'sales.orders.update', resourceKind: 'sales.order' })
    const entries = asEntries([auditItem(), auditItem({ id: 'log-2', commandId: 'customers.deals.bulk_stage' }), other])
    const [declared, sameKind, untouched] = asMasked(await redactor.redact(entries, redactorContext()))
    expect(declared.changesJson).not.toHaveProperty('valueAmount')
    expect(sameKind.changesJson).not.toHaveProperty('valueAmount')
    expect(untouched).toBe(other)
  })

  test('a viewer without a tenant or a user id sees governed values masked', async () => {
    const { redactor } = setup([policy('value_amount')], { [REVEAL_VALUE]: null })
    for (const overrides of [{ tenantId: null }, { viewerUserId: null }]) {
      const [item] = asMasked(await redactor.redact(asEntries([auditItem()]), redactorContext(overrides)))
      expect(item.changesJson.valueAmount).toEqual({ from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK })
    }
    const [revealed] = asMasked(await redactor.redact(asEntries([auditItem()]), redactorContext()))
    expect(revealed.changesJson.valueAmount).toEqual({ from: '1000.00', to: '1250.00' })
  })

  test('the viewer subject carries the API key id', () => {
    expect(redactorSubject({ viewerUserId: 'api_key:key-1', tenantId: TENANT, organizationId: NORTH }))
      .toEqual({ kind: 'principal', userId: 'api_key:key-1', tenantId: TENANT, apiKeyId: 'key-1', requiredFeatures: [], effectiveOrganizationId: NORTH })
  })

  test('a failing field access lookup propagates, so the audit-log routes fail closed', async () => {
    const redactor = createActionLogFieldRedactor({
      commands: () => new Map([
        ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
      ]),
      resolveFieldAccess: async () => { throw new Error('policy store down') },
    })
    await expect(redactor.redact(asEntries([auditItem()]), redactorContext())).rejects.toThrow('policy store down')
  })

  test('registered in the OSS redaction pipeline: masks entries, and a failure is the fail-closed 500', async () => {
    const { redactor } = setup([policy('value_amount', { defaultAccess: 'hidden' })])
    const container = createContainer()
    registerActionLogRedactor(container, redactor)
    const em = {} as ActionLogRedactorContext['em']
    const entry = auditItem({ resourceKind: 'fixtures.deal' })
    const [item] = asMasked(await redactActionLogEntries(container, em, { tenantId: TENANT, organizationId: NORTH }, USER, asEntries([entry])))
    expect(item.changesJson).not.toHaveProperty('valueAmount')
    expect(item.changesJson.title).toEqual({ from: 'Old', to: 'Deal' })

    const failing = createContainer()
    registerActionLogRedactor(failing, createActionLogFieldRedactor({
      commands: () => new Map([
        ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update'] }), moduleId: 'access_scopes' }],
      ]),
      resolveFieldAccess: async () => { throw new Error('policy store down') },
    }))
    const error = await redactActionLogEntries(failing, em, { tenantId: TENANT, organizationId: NORTH }, USER, asEntries([entry]))
      .then(() => null, (caught: unknown) => caught)
    expect(error).toBeInstanceOf(CrudHttpError)
    expect((error as CrudHttpError).status).toBe(500)
    expect((error as CrudHttpError).body).toMatchObject({ code: ACTION_LOG_REDACTION_FAILED_CODE })
  })

  test('change sets keyed by dotted paths and custom containers are masked too', () => {
    const access = {
      governed: new Map([['cf:margin', [policy('cf:margin')]], ['value_amount', [policy('value_amount', { defaultAccess: 'hidden' })]]]),
      cell: (field: string) => (field === 'cf:margin' ? { level: 'masked' as const, mask: null } : { level: 'hidden' as const, mask: null }),
    }
    expect(maskChangeSet({ 'deal.valueAmount': { from: 1, to: 2 }, 'custom.margin': { from: 'a', to: 'b' }, title: 'x' }, access, NORTH))
      .toEqual({ 'custom.margin': { from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK }, title: 'x' })
  })

  test('m14: masks and hides governed custom fields inside array-shaped custom-field containers', () => {
    const access = {
      governed: new Map([
        ['cf:margin', [policy('cf:margin')]],
        ['cf:secret_note', [policy('cf:secret_note', { defaultAccess: 'hidden' })]],
      ]),
      cell: (field: string) => (field === 'cf:margin'
        ? { level: 'masked' as const, mask: null }
        : { level: 'hidden' as const, mask: null }),
    }
    const payload = {
      customFields: [
        { key: 'margin', value: '0.31' },
        { key: 'secret_note', value: 'classified' },
        { key: 'region', value: 'north' },
      ],
      customValues: [
        { key: 'margin', from: '0.20', to: '0.31' },
      ],
    }
    expect(maskChangeSet(payload, access, NORTH)).toEqual({
      customFields: [
        { key: 'margin', value: ACCESS_SCOPE_DEFAULT_MASK },
        { key: 'region', value: 'north' },
      ],
      customValues: [
        { key: 'margin', from: ACCESS_SCOPE_DEFAULT_MASK, to: ACCESS_SCOPE_DEFAULT_MASK },
      ],
    })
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

describe('flat detail body already projected by the CRUD route', () => {
  test.each([
    ['object', { margin: '1234567890' }, (value: string) => ({ margin: value })],
    ['entry list', [{ key: 'margin', value: '1234567890' }], (value: string) => [{ key: 'margin', value }]],
  ])('does not mask custom-field containers twice (%s)', async (_name, customFields, expected) => {
    const { deps } = setup([policy('cf:margin', { maskRule: { kind: 'keep_last', count: 4 } })])
    const after = createDeclaredRouteFieldAfter(deps)
    const url = `http://localhost/api/customers/deals/${DEAL_ID}`
    const first = await after(request(url), response({ id: DEAL_ID, organizationId: NORTH, cf_margin: '1234567890', customFields }), context())
    const once = first.replace as Record<string, unknown>
    expect(once.customFields).toEqual(expected(String(once.cf_margin)))
    expect(String(once.cf_margin)).toMatch(/[^0-9]7890$/)
    const second = await after(request(url), response(once), context())
    expect({ ...once, ...second.replace }).toEqual(once)
  })
})
