/** @jest-environment node */

import { describe, expect, jest, test } from '@jest/globals'
import type { AwilixContainer } from 'awilix'
import type { PrincipalAccessSubject } from '@open-mercato/shared/lib/access'
import { createAccessScopeFieldHook, type FieldAccessRbac } from '../services/accessScopeFieldHook'
import { revealField, type FieldRevealDeps, type FieldRevealedEventPayload } from '../services/fieldReveal'
import handleFieldRevealed, { FIELD_REVEAL_AUDIT_COMMAND_ID } from '../subscribers/field-revealed-audit'
import { defineFieldBinding } from '../lib/declarations'
import type { FieldPolicyRules } from '../lib/fieldAccess'
import type { AccessScopeEntityBindings } from '../lib/registry'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const TENANT = '10000000-0000-4000-8000-000000000001'
const NORTH = '20000000-0000-4000-8000-000000000001'
const SOUTH = '20000000-0000-4000-8000-000000000002'
const DEAL = 'customers:customer_deal'
const RECORD = '30000000-0000-4000-8000-000000000001'
const REVEAL_VALUE = 'access_scopes.fields.customers:customer_deal.value_amount.reveal'
const container = {} as AwilixContainer

const subject: PrincipalAccessSubject = {
  kind: 'principal',
  userId: 'user-1',
  tenantId: TENANT,
  apiKeyId: null,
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
      fields: ['value_amount', 'probability', 'description'],
      derived: { weighted_value: { derivedFrom: ['value_amount', 'probability'] } },
    }),
    moduleId: 'access_scope_fixtures',
  }],
}

function policy(field: string, overrides: Partial<FieldPolicyRules> = {}): FieldPolicyRules {
  return { field, defaultAccess: 'masked', maskRule: null, revealFeatures: [], editFeatures: [], revealRequiresAction: false, ...overrides }
}

function setup(options: {
  policies: FieldPolicyRules[]
  grants?: Record<string, string[] | null>
  readable?: boolean
  organizationId?: string | null
  found?: boolean
  readOrganizations?: string[] | null
}) {
  const grants = options.grants ?? {}
  const rbac: FieldAccessRbac = {
    resolveFeatureOrganizationScope: async (_principal, features) => ({
      subjectId: 'user-1',
      organizations: features.length === 1 && features[0] in grants ? grants[features[0]] : [],
    }),
  }
  const hook = createAccessScopeFieldHook({
    resolveRbac: () => rbac,
    loadPolicies: async () => options.policies,
    bindingsOf: (entityId) => (entityId === DEAL ? dealBindings : null),
  })
  const emitted: FieldRevealedEventPayload[] = []
  const canReadRecord = jest.fn(async () => options.readable !== false)
  const loadTargets = jest.fn(async () => (options.found === false
    ? new Map()
    : new Map([[RECORD, { organizationId: options.organizationId === undefined ? NORTH : options.organizationId, stored: { value_amount: '1250.00', description: 'Secret terms' } }]])))
  const deps: FieldRevealDeps = {
    resolveFieldAccess: async (_container, entityId, tenantId, revealSubject) => hook.resolveFieldAccess(entityId, tenantId, revealSubject),
    loadTargets,
    canReadRecord,
    readFeatureOf: () => 'customers.deals.view',
    readOrganizationsOf: async () => (options.readOrganizations === undefined ? null : options.readOrganizations),
    emitRevealed: async (_container, payload) => { emitted.push(payload) },
    now: () => new Date('2026-12-11T12:00:00.000Z'),
  }
  return { deps, emitted, canReadRecord, loadTargets }
}

const input = (field = 'value_amount') => ({ entityId: DEAL, recordId: RECORD, field })

describe('field reveal', () => {
  test('returns the decrypted value to a reveal holder in the record company and audits it without the value', async () => {
    const { deps, emitted, canReadRecord } = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: [NORTH] } })
    await expect(revealField(container, subject, input('valueAmount'), deps)).resolves.toEqual({
      ok: true,
      field: 'value_amount',
      value: '1250.00',
      revealRequiresAction: false,
    })
    expect(canReadRecord).toHaveBeenCalledWith(container, expect.objectContaining({ requiredFeatures: ['customers.deals.view'] }), DEAL, RECORD)
    expect(emitted).toEqual([{
      tenantId: TENANT,
      organizationId: NORTH,
      userId: 'user-1',
      apiKeyId: null,
      entityId: DEAL,
      recordId: RECORD,
      field: 'value_amount',
      revealedAt: '2026-12-11T12:00:00.000Z',
    }])
    expect(JSON.stringify(emitted)).not.toContain('1250')
  })

  test('denies a caller without the reveal feature in the record company', async () => {
    const { deps, emitted } = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: [SOUTH] } })
    await expect(revealField(container, subject, input(), deps)).resolves.toEqual({
      ok: false,
      status: 403,
      code: 'ACCESS_SCOPE_FIELD_REVEAL_DENIED',
    })
    expect(emitted).toEqual([])
  })

  test('answers 404 when the row decision hides the record, before any value is loaded', async () => {
    const { deps, loadTargets, emitted } = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: null }, readable: false })
    await expect(revealField(container, subject, input(), deps)).resolves.toEqual({ ok: false, status: 404, code: null })
    expect(loadTargets).not.toHaveBeenCalled()
    expect(emitted).toEqual([])
  })

  test('answers 404 for a record in a company outside the caller read reach, before checking the reveal feature', async () => {
    const outside = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: null }, readOrganizations: [SOUTH] })
    await expect(revealField(container, subject, input(), outside.deps)).resolves.toEqual({ ok: false, status: 404, code: null })
    expect(outside.emitted).toEqual([])
    const inside = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: null }, readOrganizations: [NORTH] })
    await expect(revealField(container, subject, input(), inside.deps)).resolves.toMatchObject({ ok: true, value: '1250.00' })
    const withoutCompanyRestricted = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: null }, readOrganizations: [SOUTH], organizationId: null })
    await expect(revealField(container, subject, input(), withoutCompanyRestricted.deps)).resolves.toEqual({ ok: false, status: 404, code: null })
    const withoutCompanyTenantWide = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: null }, readOrganizations: null, organizationId: null })
    await expect(revealField(container, subject, input(), withoutCompanyTenantWide.deps)).resolves.toMatchObject({ ok: true })
  })

  test('answers 404 when the record type declares no read feature, before any value is loaded', async () => {
    const { deps, emitted, loadTargets } = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: [NORTH] } })
    await expect(revealField(container, subject, input(), { ...deps, readFeatureOf: () => null }))
      .resolves.toEqual({ ok: false, status: 404, code: null })
    expect(loadTargets).not.toHaveBeenCalled()
    expect(emitted).toEqual([])
  })

  test('answers 404 for a record that does not exist in the tenant', async () => {
    const { deps } = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: null }, found: false })
    await expect(revealField(container, subject, input(), deps)).resolves.toMatchObject({ ok: false, status: 404 })
  })

  test('reveal-requires-action policies still answer holders on this explicit action', async () => {
    const { deps, emitted } = setup({
      policies: [policy('value_amount', { revealRequiresAction: true })],
      grants: { [REVEAL_VALUE]: [NORTH] },
    })
    await expect(revealField(container, subject, input(), deps)).resolves.toMatchObject({ ok: true, value: '1250.00', revealRequiresAction: true })
    expect(emitted).toHaveLength(1)
  })

  test('a record without a company is revealed only by a tenant-wide grant', async () => {
    const scoped = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: [NORTH] }, organizationId: null })
    await expect(revealField(container, subject, input(), scoped.deps)).resolves.toMatchObject({ ok: false, status: 403 })
    const tenantWide = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: null }, organizationId: null })
    await expect(revealField(container, subject, input(), tenantWide.deps)).resolves.toMatchObject({ ok: true })
  })

  test('derived fields and fields without a policy cannot be revealed', async () => {
    const { deps } = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: null } })
    await expect(revealField(container, subject, input('weighted_value'), deps)).resolves.toEqual({
      ok: false,
      status: 422,
      code: 'ACCESS_SCOPE_FIELD_NOT_REVEALABLE',
    })
    await expect(revealField(container, subject, input('description'), deps)).resolves.toEqual({
      ok: false,
      status: 422,
      code: 'ACCESS_SCOPE_FIELD_NOT_PROTECTED',
    })
  })

  test('a read-only field returns its value without an audit event', async () => {
    const { deps, emitted } = setup({ policies: [policy('description', { defaultAccess: 'read_only' })] })
    await expect(revealField(container, subject, input('description'), deps)).resolves.toMatchObject({ ok: true, value: 'Secret terms' })
    expect(emitted).toEqual([])
  })

  test('m11: fails closed with 503 when eventBus is missing or audit emission rejects', async () => {
    const { deps } = setup({ policies: [policy('value_amount')], grants: { [REVEAL_VALUE]: [NORTH] } })
    const noEventBusContainer = {
      resolve: () => { throw new Error('missing eventBus') },
      hasRegistration: () => false,
    } as unknown as AwilixContainer
    const { defaultFieldRevealDeps } = await import('../services/fieldReveal')
    await expect(revealField(noEventBusContainer, subject, input(), {
      ...deps,
      emitRevealed: defaultFieldRevealDeps.emitRevealed,
    })).resolves.toEqual({
      ok: false,
      status: 503,
      code: 'ACCESS_SCOPE_FIELD_REVEAL_AUDIT_UNAVAILABLE',
    })

    await expect(revealField(container, subject, input(), {
      ...deps,
      emitRevealed: async () => { throw new Error('bus down') },
    })).resolves.toEqual({
      ok: false,
      status: 503,
      code: 'ACCESS_SCOPE_FIELD_REVEAL_AUDIT_UNAVAILABLE',
    })
  })
})

describe('field revealed audit subscriber', () => {
  test('writes one action log entry with actor, record and field but no value', async () => {
    const log = jest.fn(async () => null)
    await handleFieldRevealed({
      tenantId: TENANT,
      organizationId: NORTH,
      userId: 'user-1',
      apiKeyId: null,
      entityId: DEAL,
      recordId: RECORD,
      field: 'value_amount',
      revealedAt: '2026-12-11T12:00:00.000Z',
    }, { resolve: <T,>() => ({ log }) as T })
    expect(log).toHaveBeenCalledTimes(1)
    const entry = log.mock.calls[0][0] as Record<string, unknown>
    expect(entry).toMatchObject({
      tenantId: TENANT,
      organizationId: NORTH,
      actorUserId: 'user-1',
      commandId: FIELD_REVEAL_AUDIT_COMMAND_ID,
      resourceId: RECORD,
      context: expect.objectContaining({ entityId: DEAL, field: 'value_amount' }),
    })
    expect(entry).not.toHaveProperty('snapshotAfter')
    expect(JSON.stringify(entry)).not.toContain('1250')
  })

  test('is a no-op without the audit log service', async () => {
    await expect(handleFieldRevealed({ tenantId: TENANT }, { resolve: () => { throw new Error('[internal] missing') } })).resolves.toBeUndefined()
  })
})
