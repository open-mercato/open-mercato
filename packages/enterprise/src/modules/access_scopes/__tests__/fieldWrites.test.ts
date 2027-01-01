/** @jest-environment node */

import { describe, expect, jest, test } from '@jest/globals'
import { createContainer } from 'awilix'
import { RECORD_ACCESS_META_KEY, type PrincipalAccessSubject } from '@open-mercato/shared/lib/access'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { applyCommandInterceptorInput } from '@open-mercato/shared/lib/commands/command-interceptor-runner'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { dealUpdateSchema } from '@open-mercato/core/modules/customers/data/validators'
import { defineCommandBinding, defineFieldBinding } from '../lib/declarations'
import type { FieldPolicyRules } from '../lib/fieldAccess'
import { ACCESS_SCOPE_DEFAULT_MASK, applyMaskRule } from '../lib/fieldMasks'
import { ACCESS_SCOPE_FIELD_READ_ONLY, fieldValuesEqual, planFieldWrites } from '../lib/fieldWrites'
import type { AccessScopeEntityBindings } from '../lib/registry'
import { createAccessScopeFieldHook, type FieldAccessRbac } from '../services/accessScopeFieldHook'
import { createFieldWriteBefore, type FieldWriteTargetLoader } from '../services/fieldWrites'
import type { CommandInterceptorBeforeResult } from '@open-mercato/shared/lib/commands/command-interceptor'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const TENANT = '10000000-0000-4000-8000-000000000001'
const NORTH = '20000000-0000-4000-8000-000000000001'
const SOUTH = '20000000-0000-4000-8000-000000000002'
const USER = '30000000-0000-4000-8000-000000000001'
const DEAL = 'customers:customer_deal'
const DEAL_N = '40000000-0000-4000-8000-000000000001'
const DEAL_S = '40000000-0000-4000-8000-000000000002'
const fieldFeature = (field: string, unlock: 'reveal' | 'edit') => `access_scopes.fields.${DEAL}.${field}.${unlock}`

const subject: PrincipalAccessSubject = {
  kind: 'principal',
  userId: USER,
  tenantId: TENANT,
  requiredFeatures: [],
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
      readFeature: 'customers.deals.view',
      fields: ['value_amount', 'probability', 'description', 'cf:margin'],
      derived: { weighted_value: { derivedFrom: ['value_amount', 'probability'] } },
    }),
    moduleId: 'access_scope_fixtures',
  }],
}

const commands = new Map([
  ['customers.deals.create', { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.create'] }), moduleId: 'customers' }],
  ['customers.deals.update', { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.update'] }), moduleId: 'customers' }],
  ['customers.deals.delete', { ...defineCommandBinding({ entityId: DEAL, commandIds: ['customers.deals.delete'] }), moduleId: 'customers' }],
])

function policy(field: string, overrides: Partial<FieldPolicyRules> = {}): FieldPolicyRules {
  return { field, defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false, ...overrides }
}

const stored: Record<string, { organizationId: string; stored: Record<string, unknown> }> = {
  [DEAL_N]: { organizationId: NORTH, stored: { value_amount: '1250.5000', probability: 40, description: 'Secret plan', 'cf:margin': '0.31' } },
  [DEAL_S]: { organizationId: SOUTH, stored: { value_amount: '980.0000', probability: 60, description: 'South plan', 'cf:margin': '0.12' } },
}

function setup(options: {
  policies?: FieldPolicyRules[]
  grants?: Record<string, string[] | null>
  withPrincipal?: boolean
} = {}) {
  const grants = options.grants ?? {}
  const rbac: FieldAccessRbac = {
    resolveFeatureOrganizationScope: async (_principal, features) => {
      const scope = grants[features[0] ?? '']
      return { subjectId: USER, organizations: scope === undefined ? [] : scope }
    },
  }
  const loadPolicies = jest.fn(async () => options.policies ?? [])
  const hook = createAccessScopeFieldHook({
    resolveRbac: () => rbac,
    loadPolicies,
    bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
  })
  const loadTargets = jest.fn<FieldWriteTargetLoader>(async (_container, query) => (
    new Map(query.ids.filter((id) => id in stored).map((id) => [id, stored[id]!]))
  ))
  const before = createFieldWriteBefore({
    commands: () => commands,
    bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
    resolveFieldAccess: (_container, entityId, tenantId, fieldSubject) => hook.resolveFieldAccess(entityId, tenantId, fieldSubject),
    loadTargets,
  })
  const context = (commandId: string): CommandInterceptorContext => ({
    commandId,
    auth: options.withPrincipal === false
      ? null
      : { sub: USER, userId: USER, tenantId: TENANT, orgId: NORTH } as unknown as AuthContext,
    selectedOrganizationId: NORTH,
    container: createContainer(),
  })
  return { hook, before, context, loadTargets, loadPolicies }
}

async function expectReadOnly(promise: Promise<unknown>, fields: string[]) {
  const error = await promise.then(() => null, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(CrudHttpError)
  const httpError = error as CrudHttpError
  expect(httpError.status).toBe(403)
  expect(httpError.body).toMatchObject({ code: ACCESS_SCOPE_FIELD_READ_ONLY, fields, details: { fields } })
}

describe('field writes: inert by data', () => {
  test('changes nothing and loads no record when the tenant stores no field policy', async () => {
    const { before, context, loadTargets } = setup()
    await expect(before({ id: DEAL_N, valueAmount: 5, description: 'x' }, context('customers.deals.update'))).resolves.toBeUndefined()
    expect(loadTargets).not.toHaveBeenCalled()
  })

  test('ignores undeclared commands, deletes and commands without a principal', async () => {
    const { before, context, loadPolicies } = setup({ policies: [policy('description', { defaultAccess: 'read_only' })] })
    await expect(before({ id: DEAL_N, description: 'x' }, context('customers.people.update'))).resolves.toBeUndefined()
    await expect(before({ id: DEAL_N }, context('customers.deals.delete'))).resolves.toBeUndefined()
    const system = setup({ policies: [policy('description', { defaultAccess: 'read_only' })], withPrincipal: false })
    await expect(system.before({ id: DEAL_N, description: 'x' }, system.context('customers.deals.update'))).resolves.toBeUndefined()
    expect(loadPolicies).not.toHaveBeenCalled()
  })

  test('does not load the record when the payload carries no governed field', async () => {
    const { before, context, loadTargets } = setup({ policies: [policy('description', { defaultAccess: 'read_only' })] })
    await expect(before({ id: DEAL_N, title: 'Renamed', description: undefined }, context('customers.deals.update'))).resolves.toBeUndefined()
    expect(loadTargets).not.toHaveBeenCalled()
  })
})

describe('field writes: read-only fields', () => {
  test('writing a read-only field returns 403 ACCESS_SCOPE_FIELD_READ_ONLY with the field name', async () => {
    const { before, context } = setup({ policies: [policy('description', { defaultAccess: 'read_only' })] })
    await expectReadOnly(before({ id: DEAL_N, description: 'Rewritten' }, context('customers.deals.update')), ['description'])
  })

  test('the edit feature makes the field writable in its companies only', async () => {
    const { before, context } = setup({
      policies: [policy('description', { defaultAccess: 'read_only' })],
      grants: { [fieldFeature('description', 'edit')]: [NORTH] },
    })
    await expect(before({ id: DEAL_N, description: 'Rewritten' }, context('customers.deals.update'))).resolves.toBeUndefined()
    await expectReadOnly(before({ id: DEAL_S, description: 'Rewritten' }, context('customers.deals.update')), ['description'])
  })

  test('the stored value of a visible read-only field counts as unchanged and is stripped', async () => {
    const { before, context } = setup({ policies: [policy('value_amount', { defaultAccess: 'read_only' })] })
    const result = await before({ id: DEAL_N, valueAmount: 1250.5, title: 'Renamed' }, context('customers.deals.update'))
    expect(result).toEqual({ removeInputKeys: ['valueAmount'] })
  })

  test('an omitted field is unchanged', async () => {
    const { before, context } = setup({ policies: [policy('description', { defaultAccess: 'read_only' })] })
    await expect(before({ id: DEAL_N, title: 'Renamed' }, context('customers.deals.update'))).resolves.toBeUndefined()
  })
})

describe('field writes: mask round-trips', () => {
  const masked = [policy('description', { maskRule: { kind: 'keep_last', count: 2 } })]

  test('the mask the caller was shown counts as unchanged and is stripped', async () => {
    const { before, context } = setup({ policies: masked })
    const token = applyMaskRule({ kind: 'keep_last', count: 2 }, 'Secret plan')
    expect(token).toBe(`${ACCESS_SCOPE_DEFAULT_MASK}an`)
    const result = await before({ id: DEAL_N, description: token, title: 'Renamed' }, context('customers.deals.update'))
    expect(result).toEqual({ removeInputKeys: ['description'] })
  })

  test('a forged token that is not the real mask is a write and is rejected', async () => {
    const { before, context } = setup({ policies: masked })
    await expectReadOnly(before({ id: DEAL_N, description: `${ACCESS_SCOPE_DEFAULT_MASK}zz` }, context('customers.deals.update')), ['description'])
  })

  test('guessing the stored value of a masked field is a write, never an unchanged value', async () => {
    const { before, context } = setup({ policies: masked })
    await expectReadOnly(before({ id: DEAL_N, description: 'Secret plan' }, context('customers.deals.update')), ['description'])
  })

  test('a holder of the edit feature may overwrite a masked field, and the mask still means unchanged', async () => {
    const { before, context } = setup({ policies: masked, grants: { [fieldFeature('description', 'edit')]: null } })
    await expect(before({ id: DEAL_N, description: 'New plan' }, context('customers.deals.update'))).resolves.toBeUndefined()
    const token = applyMaskRule({ kind: 'keep_last', count: 2 }, 'Secret plan')
    await expect(before({ id: DEAL_N, description: token }, context('customers.deals.update')))
      .resolves.toEqual({ removeInputKeys: ['description'] })
  })

  test('custom fields: a masked value in customFields is dropped from the container, a top-level cf_ key is removed', async () => {
    const { before, context } = setup({ policies: [policy('cf:margin')] })
    await expect(before({ id: DEAL_N, customFields: { margin: ACCESS_SCOPE_DEFAULT_MASK, note: 'x' } }, context('customers.deals.update')))
      .resolves.toEqual({ modifiedInput: { customFields: { note: 'x' } } })
    await expect(before({ id: DEAL_N, cf_margin: ACCESS_SCOPE_DEFAULT_MASK }, context('customers.deals.update')))
      .resolves.toEqual({ removeInputKeys: ['cf_margin'] })
    await expectReadOnly(before({ id: DEAL_N, customFields: { margin: '0.99' } }, context('customers.deals.update')), ['margin'])
  })

  test('HTTP-shaped inputs strip the round-trip from the body', async () => {
    const { before, context } = setup({ policies: masked })
    const token = applyMaskRule({ kind: 'keep_last', count: 2 }, 'Secret plan')
    await expect(before({ body: { id: DEAL_N, description: token, title: 'Renamed' } }, context('customers.deals.update')))
      .resolves.toEqual({ modifiedInput: { body: { id: DEAL_N, title: 'Renamed' } } })
  })
})

describe('field writes: removed input keys reach the command bus', () => {
  test('the command bus executes without the unchanged keys, whatever later interceptors merge', async () => {
    const { before, context } = setup({ policies: [policy('description', { maskRule: { kind: 'keep_last', count: 2 } }), policy('cf:margin')] })
    const token = applyMaskRule({ kind: 'keep_last', count: 2 }, 'Secret plan')
    const input = { id: DEAL_N, title: 'Renamed', description: token, cf_margin: ACCESS_SCOPE_DEFAULT_MASK, customValues: { margin: ACCESS_SCOPE_DEFAULT_MASK, note: 'x' } }
    const result = await before(input, context('customers.deals.update')) as CommandInterceptorBeforeResult
    expect(result).toEqual({ modifiedInput: { customValues: { note: 'x' } }, removeInputKeys: ['cf_margin', 'description'] })
    const executed = applyCommandInterceptorInput(input, {
      modifiedInput: { ...result.modifiedInput, description: 'from a later interceptor' },
      removeInputKeys: result.removeInputKeys,
    })
    expect(executed).toEqual({ id: DEAL_N, title: 'Renamed', customValues: { note: 'x' } })
    expect(executed).not.toHaveProperty('description')
    expect(executed).not.toHaveProperty('cf_margin')
  })
})

describe('field hook: stripUnchangedFields (CRUD bodies before schema validation)', () => {
  function stripHook(
    policies: FieldPolicyRules[],
    grants: Record<string, string[] | null> = {},
    options?: { canReadRecord?: (entityId: string, subject: PrincipalAccessSubject, recordId: string) => Promise<boolean> },
  ) {
    const loadWriteTargets = jest.fn(async (query: { ids: readonly string[] }) => (
      new Map(query.ids.filter((id) => id in stored).map((id) => [id, stored[id]!]))
    ))
    const resolvedGrants: Record<string, string[] | null> = {
      'customers.deals.view': [NORTH, SOUTH],
      'customers.deals.manage': [NORTH, SOUTH],
      ...grants,
    }
    const hook = createAccessScopeFieldHook({
      resolveRbac: () => ({
        resolveFeatureOrganizationScope: async (_principal, features) => {
          const scope = resolvedGrants[features[0] ?? '']
          return { subjectId: USER, organizations: scope === undefined ? [] : scope }
        },
      }),
      loadPolicies: async () => policies,
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
      ...(options?.canReadRecord ? { canReadRecord: options.canReadRecord } : {}),
      loadWriteTargets,
    })
    return { hook, loadWriteTargets }
  }

  test('a masked numeric deal field posted as its mask token no longer fails the deal update schema', async () => {
    const { hook } = stripHook([policy('value_amount')])
    const body = { id: DEAL_N, title: 'Renamed', valueAmount: ACCESS_SCOPE_DEFAULT_MASK }
    expect(dealUpdateSchema.safeParse(body).success).toBe(false)
    const stripped = await hook.stripUnchangedFields!(DEAL, subject, DEAL_N, body)
    expect(stripped).toEqual({ id: DEAL_N, title: 'Renamed' })
    expect(dealUpdateSchema.safeParse(stripped).success).toBe(true)
  })

  test('the mask is recomputed with the policy rule and the decision in the record company', async () => {
    const rule = { kind: 'keep_last' as const, count: 2 }
    const { hook } = stripHook([policy('description', { maskRule: rule })], { [fieldFeature('description', 'reveal')]: [SOUTH] })
    const northToken = applyMaskRule(rule, 'Secret plan')
    await expect(hook.stripUnchangedFields!(DEAL, subject, DEAL_N, { id: DEAL_N, description: northToken })).resolves.toEqual({ id: DEAL_N })
    const forged = { id: DEAL_N, description: `${ACCESS_SCOPE_DEFAULT_MASK}zz` }
    await expect(hook.stripUnchangedFields!(DEAL, subject, DEAL_N, forged)).resolves.toBe(forged)
    const southToken = { id: DEAL_S, description: applyMaskRule(rule, 'South plan') }
    await expect(hook.stripUnchangedFields!(DEAL, subject, DEAL_S, southToken)).resolves.toBe(southToken)
  })

  test('the stored value of a visible read-only field is stripped, a changed value is left for the write check', async () => {
    const { hook } = stripHook([policy('probability', { defaultAccess: 'read_only' }), policy('cf:margin', { defaultAccess: 'read_only' })])
    await expect(hook.stripUnchangedFields!(DEAL, subject, DEAL_N, { id: DEAL_N, probability: '40', customFields: { margin: '0.31', note: 'x' } }))
      .resolves.toEqual({ id: DEAL_N, customFields: { note: 'x' } })
    const changed = { id: DEAL_N, probability: 41 }
    await expect(hook.stripUnchangedFields!(DEAL, subject, DEAL_N, changed)).resolves.toBe(changed)
  })

  test('guessing the stored value of a masked field is not stripped', async () => {
    const { hook } = stripHook([policy('description')])
    const guess = { id: DEAL_N, description: 'Secret plan' }
    await expect(hook.stripUnchangedFields!(DEAL, subject, DEAL_N, guess)).resolves.toBe(guess)
  })

  test('creates, system subjects and missing records strip nothing and load no record for creates', async () => {
    const { hook, loadWriteTargets } = stripHook([policy('value_amount')])
    const body = { title: 'New', valueAmount: ACCESS_SCOPE_DEFAULT_MASK }
    await expect(hook.stripUnchangedFields!(DEAL, subject, null, body)).resolves.toBe(body)
    await expect(hook.stripUnchangedFields!(DEAL, { kind: 'system', tenantId: TENANT, reason: 'test' }, DEAL_N, body)).resolves.toBe(body)
    expect(loadWriteTargets).not.toHaveBeenCalled()
    const missing = { id: 'missing', valueAmount: ACCESS_SCOPE_DEFAULT_MASK }
    await expect(hook.stripUnchangedFields!(DEAL, subject, 'missing', missing)).resolves.toBe(missing)
  })

  test('inert by data: without a stored policy the body is returned as is and no record is loaded', async () => {
    const { hook, loadWriteTargets } = stripHook([])
    const body = { id: DEAL_N, valueAmount: ACCESS_SCOPE_DEFAULT_MASK }
    await expect(hook.stripUnchangedFields!(DEAL, subject, DEAL_N, body)).resolves.toBe(body)
    const untouched = { id: DEAL_N, title: 'Renamed' }
    await expect(stripHook([policy('value_amount')]).hook.stripUnchangedFields!(DEAL, subject, DEAL_N, untouched)).resolves.toBe(untouched)
    expect(loadWriteTargets).not.toHaveBeenCalled()
  })

  test('out-of-org and unreadable records are never stripped (anti-oracle B2)', async () => {
    const body = { id: DEAL_S, valueAmount: ACCESS_SCOPE_DEFAULT_MASK }
    // Caller only has read/manage in NORTH, probing DEAL_S in SOUTH
    const orgScoped = stripHook([policy('value_amount')], {
      'customers.deals.view': [NORTH],
      'customers.deals.manage': [NORTH],
    })
    await expect(orgScoped.hook.stripUnchangedFields!(DEAL, subject, DEAL_S, body)).resolves.toBe(body)

    // Caller fails row readability check: target is never even loaded
    const canReadRecord = jest.fn(async () => false)
    const unreadable = stripHook([policy('value_amount')], {}, { canReadRecord })
    await expect(unreadable.hook.stripUnchangedFields!(DEAL, subject, DEAL_N, { id: DEAL_N, valueAmount: ACCESS_SCOPE_DEFAULT_MASK }))
      .resolves.toEqual({ id: DEAL_N, valueAmount: ACCESS_SCOPE_DEFAULT_MASK })
    expect(canReadRecord).toHaveBeenCalledTimes(1)
    expect(unreadable.loadWriteTargets).not.toHaveBeenCalled()
  })
})

describe('field writes: hidden, derived, create and bulk', () => {
  test('any value for a hidden field is rejected without the edit feature', async () => {
    const { before, context } = setup({ policies: [policy('probability', { defaultAccess: 'hidden' })] })
    await expectReadOnly(before({ id: DEAL_N, probability: 40 }, context('customers.deals.update')), ['probability'])
  })

  test('derived fields are never writable, even with the edit features of their sources', async () => {
    const { before, context } = setup({
      policies: [policy('value_amount', { defaultAccess: 'read_only' })],
      grants: { [fieldFeature('value_amount', 'edit')]: null },
    })
    await expectReadOnly(before({ id: DEAL_N, weightedValue: 10 }, context('customers.deals.update')), ['weightedValue'])
  })

  test('a create may leave a non-editable field empty but not set it', async () => {
    const { before, context, loadTargets } = setup({ policies: [policy('value_amount', { defaultAccess: 'read_only' })] })
    await expect(before({ title: 'New', valueAmount: null, organizationId: NORTH }, context('customers.deals.create'))).resolves.toBeUndefined()
    await expectReadOnly(before({ title: 'New', valueAmount: 10, organizationId: NORTH }, context('customers.deals.create')), ['valueAmount'])
    expect(loadTargets).not.toHaveBeenCalled()
  })

  test('a create checks the edit feature in the target company', async () => {
    const { before, context } = setup({
      policies: [policy('value_amount', { defaultAccess: 'read_only' })],
      grants: { [fieldFeature('value_amount', 'edit')]: [SOUTH] },
    })
    await expect(before({ title: 'New', valueAmount: 10, organizationId: SOUTH }, context('customers.deals.create'))).resolves.toBeUndefined()
    await expectReadOnly(before({ title: 'New', valueAmount: 10, organizationId: NORTH }, context('customers.deals.create')), ['valueAmount'])
  })

  test('bulk updates need the edit feature in the company of every record and never strip', async () => {
    const { before, context } = setup({
      policies: [policy('description', { defaultAccess: 'read_only' })],
      grants: { [fieldFeature('description', 'edit')]: [NORTH] },
    })
    await expect(before({ ids: [DEAL_N], description: 'x' }, context('customers.deals.update'))).resolves.toBeUndefined()
    await expectReadOnly(before({ ids: [DEAL_N, DEAL_S], description: 'x' }, context('customers.deals.update')), ['description'])
  })

  test('an update of a record that cannot be loaded is unlocked only by a tenant-wide edit grant', async () => {
    const missing = '40000000-0000-4000-8000-0000000000ff'
    const locked = setup({ policies: [policy('description', { defaultAccess: 'read_only' })], grants: { [fieldFeature('description', 'edit')]: [NORTH] } })
    await expectReadOnly(locked.before({ id: missing, description: 'x' }, locked.context('customers.deals.update')), ['description'])
    const open = setup({ policies: [policy('description', { defaultAccess: 'read_only' })], grants: { [fieldFeature('description', 'edit')]: null } })
    await expect(open.before({ id: missing, description: 'x' }, open.context('customers.deals.update'))).resolves.toBeUndefined()
  })
})

describe('field write planning helpers', () => {
  test('values compare across numeric strings and dates', () => {
    expect(fieldValuesEqual(1250.5, '1250.5000')).toBe(true)
    expect(fieldValuesEqual('2026-01-01T00:00:00.000Z', new Date('2026-01-01T00:00:00.000Z'))).toBe(true)
    expect(fieldValuesEqual(null, null)).toBe(true)
    expect(fieldValuesEqual(null, '0')).toBe(false)
    expect(fieldValuesEqual('a', 'b')).toBe(false)
  })

  test('a plan ignores fields that are not governed', () => {
    const plan = planFieldWrites({ title: 'x' }, {
      governed: new Map([['description', []]]),
      cell: () => ({ level: 'read_only', mask: null }),
      canWrite: () => false,
    }, { organizationId: NORTH, stored: {} })
    expect(plan).toEqual({ denied: [], rewrites: [] })
  })

  test('blocks array-shaped customFields and whitespace-padded keys on protected custom fields', () => {
    const access = {
      governed: new Map([['cf:margin', true]]),
      cell: () => ({ level: 'masked' as const, mask: null }),
      canWrite: () => false,
    }
    const arrayDenied = planFieldWrites({
      customFields: [{ key: 'margin', value: '0.99' }],
    }, access, { organizationId: NORTH, stored: { 'cf:margin': '0.31' } })
    expect(arrayDenied.denied).toEqual(['margin'])

    const paddedDenied = planFieldWrites({
      customFields: { ' margin ': '0.99' },
    }, access, { organizationId: NORTH, stored: { 'cf:margin': '0.31' } })
    expect(paddedDenied.denied).toEqual([' margin '])

    const arrayUnchanged = planFieldWrites({
      customFields: [{ key: ' margin ', value: ACCESS_SCOPE_DEFAULT_MASK }],
    }, access, { organizationId: NORTH, stored: { 'cf:margin': '0.31' } })
    expect(arrayUnchanged.denied).toEqual([])
    expect(arrayUnchanged.rewrites).toEqual([{ key: 'margin', field: 'cf:margin', container: 'customFields', index: 0 }])
  })
})

describe('_access edit levels', () => {
  function hookWith(writable: string[] | null, grants: Record<string, string[] | null> = {}) {
    return createAccessScopeFieldHook({
      resolveRbac: () => ({
        resolveFeatureOrganizationScope: async (_principal, features) => ({
          subjectId: USER,
          organizations: (features[0] ?? '') in grants ? grants[features[0] ?? ''] : [],
        }),
      }),
      loadPolicies: async () => [policy('description', { defaultAccess: 'read_only' })],
      bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
      resolveWritableIds: async () => (writable ? new Set(writable) : null),
    })
  }
  const rows = () => [
    { id: DEAL_N, organization_id: NORTH, description: 'Secret plan' },
    { id: DEAL_S, organization_id: SOUTH, description: 'South plan' },
  ]

  test('canEdit follows the row write scope and locks editable fields of rows the caller cannot change', async () => {
    const hook = hookWith([DEAL_N], { [fieldFeature('description', 'edit')]: null })
    const [north, south] = await hook.projectRows(DEAL, subject, rows())
    expect(north[RECORD_ACCESS_META_KEY]).toEqual({ canEdit: true, fields: { description: 'editable' } })
    expect(south[RECORD_ACCESS_META_KEY]).toEqual({ canEdit: false, fields: { description: 'read_only' } })
  })

  test('the edit feature decides editable versus read_only per company', async () => {
    const hook = hookWith([DEAL_N, DEAL_S], { [fieldFeature('description', 'edit')]: [SOUTH] })
    const [north, south] = await hook.projectRows(DEAL, subject, rows())
    expect((north[RECORD_ACCESS_META_KEY] as { fields: Record<string, string> }).fields.description).toBe('read_only')
    expect((south[RECORD_ACCESS_META_KEY] as { fields: Record<string, string> }).fields.description).toBe('editable')
  })

  test('without a row write rule canEdit is not reported', async () => {
    const [north] = await hookWith(null).projectRows(DEAL, subject, rows())
    expect(north[RECORD_ACCESS_META_KEY]).not.toHaveProperty('canEdit')
  })
})
