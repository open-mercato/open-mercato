/** @jest-environment node */

import { describe, expect, jest, test } from '@jest/globals'
import {
  ACCESS_FIELD_QUERY_DENIED_CODE,
  AccessFieldQueryDeniedError,
  AccessSubjectRequiredError,
  createRecordAccess,
  fieldHookAppliesTo,
  resolveAccessFieldQueryDeniedCode,
  isAccessFieldQueryDeniedError,
  RECORD_ACCESS_META_KEY,
  type FieldUse,
  type PrincipalAccessSubject,
} from '@open-mercato/shared/lib/access'
import { createAccessScopeFieldHook, type FieldAccessRbac } from '../services/accessScopeFieldHook'
import { createAccessScopeQueryHook } from '../services/accessScopeQueryHook'
import { defineFieldBinding } from '../lib/declarations'
import { ACCESS_SCOPE_DEFAULT_MASK } from '../lib/fieldMasks'
import type { FieldPolicyRules } from '../lib/fieldAccess'
import type { AccessScopeEntityBindings } from '../lib/registry'

const TENANT = '10000000-0000-4000-8000-000000000001'
const NORTH = '20000000-0000-4000-8000-000000000001'
const SOUTH = '20000000-0000-4000-8000-000000000002'
const DEAL = 'customers:customer_deal'
const REVEAL_VALUE = 'access_scopes.fields.customers:customer_deal.value_amount.reveal'
const EDIT_VALUE = 'access_scopes.fields.customers:customer_deal.value_amount.edit'

const subject: PrincipalAccessSubject = {
  kind: 'principal',
  userId: 'user-1',
  tenantId: TENANT,
  requiredFeatures: ['customers.deals.view'],
  effectiveOrganizationId: null,
}

const dealBindings: AccessScopeEntityBindings = {
  entityId: DEAL,
  restrictions: [],
  relationship: null,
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

function emptyUse(overrides: Partial<FieldUse> = {}): FieldUse {
  return { filter: [], sort: [], group: [], aggregate: [], search: [], ...overrides }
}

function setup(options: {
  policies?: FieldPolicyRules[]
  grants?: Record<string, string[] | null>
  bindings?: AccessScopeEntityBindings | null
} = {}) {
  const grants: Record<string, string[] | null> = { 'customers.deals.view': [NORTH, SOUTH], ...(options.grants ?? {}) }
  const resolveFeatureOrganizationScope = jest.fn(async (_principal: string, features: readonly string[]) => {
    const scopes = features.map((feature) => (feature in grants ? grants[feature] : []))
    if (features.length === 0) return { subjectId: 'user-1', organizations: [NORTH, SOUTH] }
    if (scopes.every((scope) => scope === null)) return { subjectId: 'user-1', organizations: null }
    const lists = scopes.map((scope) => scope ?? [NORTH, SOUTH])
    return { subjectId: 'user-1', organizations: lists.reduce((left, right) => left.filter((id) => right.includes(id))) }
  })
  const rbac: FieldAccessRbac = { resolveFeatureOrganizationScope }
  const loadPolicies = jest.fn(async () => options.policies ?? [])
  const hook = createAccessScopeFieldHook({
    resolveRbac: () => rbac,
    loadPolicies,
    bindingsOf: (entityId) => (entityId === DEAL ? (options.bindings === undefined ? dealBindings : options.bindings) : null),
  })
  return { hook, loadPolicies, resolveFeatureOrganizationScope }
}

const rows = () => [
  { id: 'd1', organization_id: NORTH, title: 'North deal', value_amount: '1250.00', probability: 40, weighted_value: 500 },
  { id: 'd2', organization_id: SOUTH, title: 'South deal', value_amount: '980.00', probability: 60, weighted_value: 588 },
]

describe('field access hook: inert by data', () => {
  test('returns the same rows without _access when the tenant stores no field policy', async () => {
    const { hook } = setup()
    const input = rows()
    const projected = await hook.projectRows(DEAL, subject, input)
    expect(projected).toBe(input)
    expect(projected[0]).not.toHaveProperty(RECORD_ACCESS_META_KEY)
    await expect(hook.validateQuery(DEAL, subject, emptyUse({ filter: ['value_amount'], sort: ['value_amount'] }))).resolves.toBeUndefined()
    await expect(hook.excludedIndexFields(DEAL, TENANT)).resolves.toEqual([])
  })

  test('never loads policies for record types without field bindings', async () => {
    const { hook, loadPolicies } = setup({ bindings: null, policies: [policy('value_amount')] })
    const input = rows()
    expect(await hook.projectRows(DEAL, subject, input)).toBe(input)
    await hook.validateQuery(DEAL, subject, emptyUse({ filter: ['value_amount'] }))
    expect(await hook.excludedIndexFields(DEAL, TENANT)).toEqual([])
    expect(loadPolicies).not.toHaveBeenCalled()
  })

  test('leaves rows unchanged for the system subject', async () => {
    const { hook, loadPolicies } = setup({ policies: [policy('value_amount')] })
    const input = rows()
    expect(await hook.projectRows(DEAL, { kind: 'system', tenantId: TENANT, reason: 'search-reindex' }, input)).toBe(input)
    expect(loadPolicies).not.toHaveBeenCalled()
  })
})

describe('field access hook: governs', () => {
  test('governs only record types with field bindings, derived fields included', () => {
    const { hook } = setup()
    expect(hook.governs?.(DEAL)).toBe(true)
    expect(fieldHookAppliesTo(hook, DEAL)).toBe(true)
    expect(hook.governs?.('customers:customer_person')).toBe(false)
    expect(fieldHookAppliesTo(hook, 'customers:customer_person')).toBe(false)
  })

  test('a binding with only derived fields still governs its record type', () => {
    const derivedOnly: AccessScopeEntityBindings = {
      ...dealBindings,
      fields: [{
        ...defineFieldBinding({ entityId: DEAL, fields: [], derived: { weighted_value: { derivedFrom: ['value_amount'] } } }),
        moduleId: 'access_scope_fixtures',
      }],
    }
    const { hook } = setup({ bindings: derivedOnly })
    expect(hook.governs?.(DEAL)).toBe(true)
  })

  test('an ungoverned record type is skipped by the OSS projector without an access subject', async () => {
    const { hook, loadPolicies } = setup({ policies: [policy('value_amount')] })
    const recordAccess = createRecordAccess({ fieldHook: hook })
    const unrelated = [{ id: 'p1', organization_id: NORTH, first_name: 'Ada' }]
    await expect(recordAccess.projectRows('customers:customer_person', null, unrelated)).resolves.toBe(unrelated)
    expect(loadPolicies).not.toHaveBeenCalled()
  })

  test('a governed record type still requires an access subject', async () => {
    const { hook } = setup({ policies: [policy('value_amount')] })
    const recordAccess = createRecordAccess({ fieldHook: hook })
    await expect(recordAccess.projectRows(DEAL, null, rows())).rejects.toBeInstanceOf(AccessSubjectRequiredError)
  })
})

describe('field access hook: per-company reveal', () => {
  test('a reveal holder in one company sees the value there and the mask elsewhere', async () => {
    const { hook } = setup({
      policies: [policy('value_amount', { maskRule: { kind: 'keep_last', count: 2 } })],
      grants: { [REVEAL_VALUE]: [NORTH] },
    })
    const [north, south] = await hook.projectRows(DEAL, subject, rows())
    expect(north.value_amount).toBe('1250.00')
    expect(south.value_amount).toBe(`${ACCESS_SCOPE_DEFAULT_MASK}00`)
    expect(north[RECORD_ACCESS_META_KEY]).toEqual({ fields: { value_amount: 'read_only', valueAmount: 'read_only', weighted_value: 'read_only', weightedValue: 'read_only' } })
    expect(south[RECORD_ACCESS_META_KEY]).toEqual({ fields: { value_amount: 'masked', valueAmount: 'masked', weighted_value: 'masked', weightedValue: 'masked' } })
    expect(south.weighted_value).toBe(ACCESS_SCOPE_DEFAULT_MASK)
  })

  test('a declared reveal feature unlocks too, and the edit feature makes the field editable', async () => {
    const { hook } = setup({
      policies: [policy('value_amount', { revealFeatures: ['customers.deals.value.reveal'] })],
      grants: { 'customers.deals.value.reveal': null, [EDIT_VALUE]: [SOUTH] },
    })
    const [north, south] = await hook.projectRows(DEAL, subject, rows())
    expect(north.value_amount).toBe('1250.00')
    expect((north[RECORD_ACCESS_META_KEY] as { fields: Record<string, string> }).fields.value_amount).toBe('read_only')
    expect((south[RECORD_ACCESS_META_KEY] as { fields: Record<string, string> }).fields.value_amount).toBe('editable')
  })

  test('a derived field is never reported editable, even where every source is editable', async () => {
    const { hook } = setup({
      policies: [policy('value_amount')],
      grants: { [REVEAL_VALUE]: null, [EDIT_VALUE]: null },
    })
    const [north] = await hook.projectRows(DEAL, subject, rows())
    expect(north[RECORD_ACCESS_META_KEY]).toEqual({ fields: { value_amount: 'editable', valueAmount: 'editable', weighted_value: 'read_only', weightedValue: 'read_only' } })
    const access = await hook.resolveFieldAccess(DEAL, TENANT, subject)
    expect(access?.cell('value_amount', NORTH).level).toBe('editable')
    expect(access?.cell('weighted_value', NORTH)).toEqual({ level: 'read_only', mask: null })
    expect(access?.canWrite('weighted_value', NORTH)).toBe(false)
  })

  test('hidden fields are removed from rows without the reveal feature', async () => {
    const { hook } = setup({ policies: [policy('probability', { defaultAccess: 'hidden' })] })
    const [north] = await hook.projectRows(DEAL, subject, rows())
    expect(north).not.toHaveProperty('probability')
    expect(north).not.toHaveProperty('weighted_value')
    expect(north.value_amount).toBe('1250.00')
    expect(north[RECORD_ACCESS_META_KEY]).toEqual({ fields: { probability: 'hidden', weighted_value: 'hidden', weightedValue: 'hidden' } })
  })

  test('fails closed when the rbac service cannot resolve features', async () => {
    const hook = createAccessScopeFieldHook({
      resolveRbac: () => null,
      loadPolicies: async () => [policy('value_amount')],
      bindingsOf: () => dealBindings,
    })
    const [north] = await hook.projectRows(DEAL, subject, rows())
    expect(north.value_amount).toBe(ACCESS_SCOPE_DEFAULT_MASK)
  })

  test('resolves each unlocking feature once per hook instance', async () => {
    const { hook, resolveFeatureOrganizationScope } = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: [NORTH] } })
    await hook.projectRows(DEAL, subject, rows())
    await hook.projectRows(DEAL, subject, rows())
    const revealCalls = resolveFeatureOrganizationScope.mock.calls.filter(([, features]) => features.includes(REVEAL_VALUE))
    expect(revealCalls).toHaveLength(1)
  })
})

describe('field access hook: query validation', () => {
  async function denial(promise: Promise<void>) {
    try {
      await promise
    } catch (error) {
      return error
    }
    throw new Error('[internal] expected a field query denial')
  }

  test.each([
    ['filter', emptyUse({ filter: ['value_amount'] })],
    ['sort', emptyUse({ sort: ['valueAmount'] })],
    ['search', emptyUse({ search: ['value_amount'] })],
    ['group', emptyUse({ group: ['value_amount'] })],
    ['aggregate', emptyUse({ aggregate: ['value_amount'] })],
    ['a derived field', emptyUse({ sort: ['weighted_value'] })],
  ])('rejects %s on a masked field with ACCESS_SCOPE_FIELD_QUERY_DENIED', async (_label, use) => {
    const { hook } = setup({ policies: [policy('value_amount')] })
    const error = await denial(hook.validateQuery(DEAL, subject, use))
    expect(isAccessFieldQueryDeniedError(error)).toBe(true)
    expect((error as { code: string }).code).toBe(ACCESS_FIELD_QUERY_DENIED_CODE)
    expect((error as { providerCode: string }).providerCode).toBe('ACCESS_SCOPE_FIELD_QUERY_DENIED')
    expect(resolveAccessFieldQueryDeniedCode(error as AccessFieldQueryDeniedError)).toBe('ACCESS_SCOPE_FIELD_QUERY_DENIED')
    expect((error as { status: number }).status).toBe(403)
  })

  test('a masked field is no oracle even when the reveal reaches only part of the caller reach', async () => {
    const { hook } = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: [NORTH] } })
    await expect(hook.validateQuery(DEAL, subject, emptyUse({ filter: ['value_amount'] }))).rejects.toMatchObject({
      fields: ['value_amount'],
    })
  })

  test('allows the query when the reveal covers every company the caller can query', async () => {
    const { hook } = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: [NORTH, SOUTH] } })
    await expect(hook.validateQuery(DEAL, subject, emptyUse({ filter: ['value_amount'], sort: ['value_amount'] }))).resolves.toBeUndefined()
  })

  test('an unknown (empty) reach is covered only by a tenant-wide reveal', async () => {
    const partial = setup({ policies: [policy('value_amount')], grants: { 'customers.deals.view': [], [REVEAL_VALUE]: [NORTH] } })
    await expect(partial.hook.validateQuery(DEAL, subject, emptyUse({ filter: ['value_amount'] }))).rejects.toMatchObject({ fields: ['value_amount'] })
    const tenantWide = setup({ policies: [policy('value_amount')], grants: { 'customers.deals.view': [], [REVEAL_VALUE]: null } })
    await expect(tenantWide.hook.validateQuery(DEAL, subject, emptyUse({ filter: ['value_amount'] }))).resolves.toBeUndefined()
  })

  test('read-only fields stay queryable and ungoverned fields are ignored', async () => {
    const { hook } = setup({ policies: [policy('probability', { defaultAccess: 'read_only' }), policy('value_amount')] })
    await expect(hook.validateQuery(DEAL, subject, emptyUse({ filter: ['probability', 'title'], sort: ['created_at'] }))).resolves.toBeUndefined()
  })

  test('revealRequiresAction keeps the field out of queries even for holders', async () => {
    const { hook } = setup({ policies: [policy('value_amount', { revealRequiresAction: true })], grants: { [REVEAL_VALUE]: null } })
    await expect(hook.validateQuery(DEAL, subject, emptyUse({ sort: ['value_amount'] }))).rejects.toMatchObject({ fields: ['value_amount'] })
  })
})

describe('search exclusion', () => {
  test('excludes every governed field, derived ones included, in all key forms', async () => {
    const { hook } = setup({ policies: [policy('probability', { defaultAccess: 'read_only' })] })
    expect(await hook.excludedIndexFields(DEAL, TENANT)).toEqual(['probability', 'weightedValue', 'weighted_value'])
  })

  test('the query hook delegates excludedIndexFields to the field policies', async () => {
    const resolveExcludedIndexFields = jest.fn(async () => ['value_amount'])
    const queryHook = createAccessScopeQueryHook({
      resolveRbac: () => null,
      resolveTable: () => null,
      bindingsOf: () => null,
      resolveExcludedIndexFields,
    })
    expect(await queryHook.excludedIndexFields?.(DEAL, TENANT)).toEqual(['value_amount'])
    expect(resolveExcludedIndexFields).toHaveBeenCalledWith(DEAL, TENANT)
    const inert = createAccessScopeQueryHook({ resolveRbac: () => null, resolveTable: () => null, bindingsOf: () => null })
    expect(await inert.excludedIndexFields?.(DEAL, TENANT)).toEqual([])
  })
})
