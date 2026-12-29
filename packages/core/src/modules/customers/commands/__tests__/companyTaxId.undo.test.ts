jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(async (...args: unknown[]) => {
    const [em, entity, where, options] = args as [
      { findOne: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> },
      unknown,
      unknown,
      unknown,
    ]
    return em.findOne(entity, where, options)
  }),
}))

import '@open-mercato/core/modules/customers/commands'
import { asValue, createContainer } from 'awilix'
import type { AccessScopeFieldHook } from '@open-mercato/shared/lib/access/types'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CustomerCompanyIdentifier, CustomerCompanyProfile, CustomerEntity } from '../../data/entities'
import { legacyTaxIdentifier } from '../../lib/companyIdentifierValues'

const ORG_ID = '70000000-0000-4000-8000-000000000001'
const TENANT_ID = '70000000-0000-4000-8000-000000000002'
const COMPANY_ID = '70000000-0000-4000-8000-000000000003'
const PROFILE_ID = '70000000-0000-4000-8000-000000000004'
const PRIMARY_ID = '70000000-0000-4000-8000-000000000005'
const RESTORED_TAX_ID = 'PL1234567890'

type ProfileRecord = { id?: string; taxId?: string | null; legalName?: string | null }

function makeBeforeSnapshot() {
  return {
    entity: {
      id: COMPANY_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      displayName: 'Acme Corp',
      description: null,
      ownerUserId: null,
      primaryEmail: null,
      primaryPhone: null,
      status: null,
      lifecycleStage: null,
      source: null,
      temperature: null,
      renewalQuarter: null,
      nextInteractionAt: null,
      nextInteractionName: null,
      nextInteractionRefId: null,
      nextInteractionIcon: null,
      nextInteractionColor: null,
      isActive: true,
    },
    profile: {
      id: PROFILE_ID,
      legalName: 'Acme Corporation',
      brandName: null,
      domain: null,
      websiteUrl: null,
      industry: null,
      sizeBucket: null,
      taxId: RESTORED_TAX_ID,
      annualRevenue: null,
    },
    tagIds: [],
    deals: [],
    members: [],
  }
}

function makeEm(existingProfile: ProfileRecord | null, primary?: CustomerCompanyIdentifier) {
  const entity = { id: COMPANY_ID, organizationId: ORG_ID, tenantId: TENANT_ID, kind: 'company', updatedAt: new Date() }
  const created: ProfileRecord[] = []
  const em = {
    fork: jest.fn(() => em),
    findOne: jest.fn(async (ctor: unknown) => {
      if (ctor === CustomerEntity) return entity
      if (ctor === CustomerCompanyProfile) return existingProfile
      if (ctor === CustomerCompanyIdentifier) return primary ?? null
      return null
    }),
    find: jest.fn(async () => []),
    count: jest.fn(async () => 0),
    nativeDelete: jest.fn(async () => undefined),
    nativeUpdate: jest.fn(async () => undefined),
    flush: jest.fn(async () => undefined),
    persist: jest.fn(),
    remove: jest.fn(),
    create: jest.fn((ctor: unknown, data: ProfileRecord) => {
      if (ctor === CustomerCompanyProfile) created.push(data)
      return data
    }),
    getReference: jest.fn((_ctor: unknown, id: string) => ({ id })),
    transactional: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(em)),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }
  return { em, created }
}

function makeCtx(em: unknown): CommandRuntimeContext {
  const dataEngine = {
    setCustomFields: jest.fn(async () => undefined),
    emitOrmEntityEvent: jest.fn(async () => undefined),
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => undefined),
  }
  return {
    container: createContainer().register({
      em: asValue(em),
      dataEngine: asValue(dataEngine),
      eventBus: asValue({ emitEvent: jest.fn(async () => undefined) }),
      rbacService: asValue({ userHasAllFeaturesWithEntityManager: jest.fn(async () => true) }),
    }),
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request: undefined,
  } as unknown as CommandRuntimeContext
}

async function runUndo(commandId: string, em: unknown) {
  const handler = commandRegistry.get(commandId) as CommandHandler
  expect(handler?.undo).toBeDefined()
  await handler.undo!({
    input: {},
    ctx: makeCtx(em),
    logEntry: { payload: { undo: { before: makeBeforeSnapshot() } } },
  } as unknown as Parameters<NonNullable<CommandHandler['undo']>>[0])
}

describe('company VAT ID undo', () => {
  it.each([RESTORED_TAX_ID, null])('keeps a later qualified primary when replaying a legacy rename that echoed %s', async (taxId) => {
    const profile = { id: PROFILE_ID, taxId: 'DE000000000', legalName: 'Renamed' }
    const primary = Object.assign(new CustomerCompanyIdentifier(), legacyTaxIdentifier(profile.taxId, ORG_ID), {
      id: PRIMARY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, companyEntityId: COMPANY_ID, type: 'eu_vat', country: 'DE',
    })
    const { em } = makeEm(profile, primary)
    const update = commandRegistry.get('customers.companies.update')!
    const original = makeBeforeSnapshot()
    const before = { ...original, profile: { ...original.profile, taxId } }
    const after = { ...before, profile: { ...before.profile, legalName: 'Renamed' } }
    const logEntry = { commandPayload: { undo: { before, after } } }
    const ctx = makeCtx(em)
    const input = { id: COMPANY_ID, legalName: 'Renamed', taxId }
    await update.undo!({ input, ctx, logEntry })
    expect(profile).toMatchObject({ taxId: 'DE000000000', legalName: before.profile.legalName })
    await update.redo!({ input, ctx, logEntry })
    expect(profile).toMatchObject({ taxId: 'DE000000000', legalName: 'Renamed' })
    expect(primary).toMatchObject({ id: PRIMARY_ID, type: 'eu_vat', country: 'DE', value: 'DE000000000' })
  })

  it('respects a read-only primary for company edits, clears and undo while permitting unchanged or omitted VAT', async () => {
    const profile = { id: PROFILE_ID, taxId: 'DE000000000', legalName: 'Changed' }
    const primary = Object.assign(new CustomerCompanyIdentifier(), legacyTaxIdentifier(profile.taxId, ORG_ID), {
      id: PRIMARY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, companyEntityId: COMPANY_ID,
    })
    const { em } = makeEm(profile, primary)
    const ctx = makeCtx(em)
    const hook: AccessScopeFieldHook = {
      governs: (entityId) => entityId === 'customers:customer_company_identifier',
      validateQuery: async () => undefined,
      projectRows: async (_entityId, _subject, rows) => rows.map((row) =>
        row.id === PRIMARY_ID ? { ...row, _access: { fields: { value: 'read_only' } } } : row),
    }
    ctx.container.register({ accessScopeFieldHook: asValue(hook) })
    const update = commandRegistry.get('customers.companies.update')!
    for (const taxId of ['DE001', null]) {
      await expect(update.execute({ id: COMPANY_ID, taxId }, ctx)).rejects.toMatchObject({ status: 403 })
    }
    await expect(update.undo!({
      input: {}, ctx, logEntry: { commandPayload: { undo: { before: makeBeforeSnapshot() } } },
    })).rejects.toMatchObject({ status: 403 })
    await update.execute({ id: COMPANY_ID, taxId: profile.taxId, legalName: 'Unchanged VAT' }, ctx)
    await update.execute({ id: COMPANY_ID, legalName: 'Omitted VAT' }, ctx)
    expect(profile).toMatchObject({ taxId: 'DE000000000', legalName: 'Omitted VAT' })
    expect(primary).toMatchObject({ deletedAt: null, value: 'DE000000000' })
  })

  it.each(['customers.companies.update', 'customers.companies.delete'])(
    '%s undo restores the VAT ID on an existing profile',
    async (commandId) => {
      const profile: ProfileRecord = { id: PROFILE_ID, taxId: 'DE000000000', legalName: 'Changed' }
      const { em } = makeEm(profile)

      await runUndo(commandId, em)

      expect(profile.taxId).toBe(RESTORED_TAX_ID)
      expect(profile.legalName).toBe('Acme Corporation')
    },
  )

  it.each(['customers.companies.update', 'customers.companies.delete'])(
    '%s undo recreates a removed profile with its VAT ID',
    async (commandId) => {
      const { em, created } = makeEm(null)

      await runUndo(commandId, em)

      expect(created).toHaveLength(1)
      expect(created[0]).toMatchObject({ id: PROFILE_ID, taxId: RESTORED_TAX_ID })
    },
  )
})
