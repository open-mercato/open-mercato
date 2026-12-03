jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string, params?: Record<string, unknown>) =>
      (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, name) => (params && name in params ? String(params[name]) : match)),
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async () => []),
  findOneWithDecryption: jest.fn(async (
    manager: { findOne: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> },
    entity: unknown, where: unknown, options?: unknown,
  ) => manager.findOne(entity, where, options)),
}))

const mockLoadCustomFieldValues = jest.fn(async () => ({}))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/custom-fields'),
  loadCustomFieldValues: (...args: unknown[]) => mockLoadCustomFieldValues(...(args as [])),
}))

const mockWithCompanyHierarchyLock = jest.fn(
  async (em: unknown, _scope: unknown, fn: (txEm: unknown) => Promise<unknown>) => fn(em),
)
const mockAssertCompanyParentAssignable = jest.fn(async () => undefined)
const mockCountCompanyChildReferences = jest.fn(async () => 0)
jest.mock('../../lib/companyHierarchy', () => ({
  ...jest.requireActual('../../lib/companyHierarchy'),
  withCompanyHierarchyLock: (...args: [unknown, unknown, (txEm: unknown) => Promise<unknown>]) => mockWithCompanyHierarchyLock(...args),
  assertCompanyParentAssignable: (...args: unknown[]) => mockAssertCompanyParentAssignable(...(args as [])),
  countCompanyChildReferences: (...args: unknown[]) => mockCountCompanyChildReferences(...(args as [])),
}))

import '@open-mercato/core/modules/customers/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerCompanyProfile, CustomerEntity, CustomerInteraction } from '../../data/entities'

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const COMPANY_ID = '33333333-3333-4333-8333-333333333333'
const PARENT_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_PARENT_ID = '55555555-5555-4555-8555-555555555555'
const LOADED_VERSION = new Date('2026-01-01T10:00:00.000Z')
const SCOPE = { tenantId: TENANT_ID, organizationId: ORG_ID }

function makeCompany(): CustomerEntity {
  return {
    id: COMPANY_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    kind: 'company',
    displayName: 'Acme Corp',
    isActive: true,
    createdAt: LOADED_VERSION,
    updatedAt: LOADED_VERSION,
    deletedAt: null,
  } as unknown as CustomerEntity
}

function makeProfile(parentCompanyId: string | null): CustomerCompanyProfile {
  return {
    id: 'profile-1',
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    parentCompanyId,
  } as unknown as CustomerCompanyProfile
}

function makeEm(company: CustomerEntity | null, profile: CustomerCompanyProfile | null) {
  const em: Record<string, unknown> = {
    fork: jest.fn(() => em),
    findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
      if (ctor === Organization) return { id: where.id }
      if (ctor === CustomerEntity) return company
      if (ctor === CustomerCompanyProfile) return profile
      return null
    }),
    find: jest.fn(async () => []),
    count: jest.fn(async () => 0),
    create: jest.fn((ctor: unknown, values: Record<string, unknown>) => ({
      id: ctor === CustomerEntity ? 'new-company' : 'new-profile',
      ...values,
    })),
    flush: jest.fn(async () => undefined),
    transactional: jest.fn(async (fn: (inner: unknown) => unknown) => fn(em)),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    persist: jest.fn(),
    remove: jest.fn(),
    nativeDelete: jest.fn(async () => 0),
    nativeUpdate: jest.fn(async () => 0),
    getReference: jest.fn((_ctor: unknown, id: string) => ({ id })),
  }
  return em
}

function makeCtx(em: Record<string, unknown>, request?: Request): CommandRuntimeContext {
  const dataEngine = {
    setCustomFields: jest.fn(async () => undefined),
    emitOrmEntityEvent: jest.fn(async () => undefined),
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => undefined),
  }
  return {
    container: {
      resolve: (token: string): unknown => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        if (token === 'eventBus') return { emitEvent: jest.fn(async () => undefined) }
        if (token === 'rbacService') return { userHasAllFeaturesWithEntityManager: jest.fn(async () => true) }
        throw new Error(`Unexpected DI token: ${token}`)
      },
    },
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request,
  } as unknown as CommandRuntimeContext
}

function handler(id: string): CommandHandler {
  return commandRegistry.get(id) as CommandHandler
}

beforeEach(() => {
  mockLoadCustomFieldValues.mockClear()
  mockWithCompanyHierarchyLock.mockClear()
  mockAssertCompanyParentAssignable.mockReset()
  mockAssertCompanyParentAssignable.mockResolvedValue(undefined)
  mockCountCompanyChildReferences.mockReset()
  mockCountCompanyChildReferences.mockResolvedValue(0)
})

describe('customers.companies.create — parent company', () => {
  it('validates and stores the parent inside the hierarchy lock', async () => {
    const em = makeEm(null, null)
    await handler('customers.companies.create').execute(
      { displayName: 'Child Co', tenantId: TENANT_ID, organizationId: ORG_ID, parentCompanyId: PARENT_ID },
      makeCtx(em),
    )
    expect(mockWithCompanyHierarchyLock).toHaveBeenCalledWith(em, SCOPE, expect.any(Function))
    expect(mockAssertCompanyParentAssignable).toHaveBeenCalledWith(em, SCOPE, null, PARENT_ID)
    expect(em.create).toHaveBeenCalledWith(CustomerCompanyProfile, expect.objectContaining({ parentCompanyId: PARENT_ID }))
  })

  it('does not take the hierarchy lock without a parent', async () => {
    const em = makeEm(null, null)
    await handler('customers.companies.create').execute(
      { displayName: 'Standalone Co', tenantId: TENANT_ID, organizationId: ORG_ID },
      makeCtx(em),
    )
    expect(mockWithCompanyHierarchyLock).not.toHaveBeenCalled()
    expect(mockAssertCompanyParentAssignable).not.toHaveBeenCalled()
  })

  it('keeps a parent set by someone else out of the log of a parentless create', async () => {
    const company = makeCompany()
    const after = { entity: { ...company }, profile: { id: 'profile-1', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    const log = await handler('customers.companies.create').buildLog!({
      input: { displayName: 'Standalone Co' },
      result: { entityId: COMPANY_ID, companyId: 'profile-1' },
      snapshots: { after },
      ctx: makeCtx(makeEm(company, makeProfile(PARENT_ID))),
    } as never) as { payload: { undo: { after: { profile: Record<string, unknown> } } } }
    expect(log.payload.undo.after.profile).not.toHaveProperty('parentCompanyId')
  })

  it('records the parent restored by a create redo in the redo log', async () => {
    const company = makeCompany()
    const after = { entity: { ...company }, profile: { id: 'profile-1', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    const em = makeEm(null, null)
    const command = handler('customers.companies.create')
    const result = await command.redo!({
      input: undefined,
      logEntry: { resourceId: COMPANY_ID, commandPayload: { undo: { after } } },
      ctx: makeCtx(em),
    } as never)
    expect(mockWithCompanyHierarchyLock).toHaveBeenCalledTimes(1)
    expect(mockAssertCompanyParentAssignable).toHaveBeenCalledWith(em, SCOPE, COMPANY_ID, PARENT_ID)

    const capturedLater = { ...after, profile: { id: 'profile-1', parentCompanyId: OTHER_PARENT_ID } }
    const log = await command.buildLog!({
      input: undefined,
      result,
      snapshots: { after: capturedLater },
      ctx: makeCtx(em),
    } as never) as { payload: { undo: { after: { profile: Record<string, unknown> } } } }
    expect(log.payload.undo.after.profile.parentCompanyId).toBe(PARENT_ID)
  })

  it('redoes a create logged before the hierarchy without the lock or a parent', async () => {
    const company = makeCompany()
    const after = { entity: { ...company }, profile: { id: 'profile-1' }, tagIds: [], custom: {} }
    const em = makeEm(null, null)
    await handler('customers.companies.create').redo!({
      input: undefined,
      logEntry: { resourceId: COMPANY_ID, commandPayload: { undo: { after } } },
      ctx: makeCtx(em),
    } as never)
    expect(mockWithCompanyHierarchyLock).not.toHaveBeenCalled()
    expect(mockAssertCompanyParentAssignable).not.toHaveBeenCalled()
    const profileCreate = (em.create as jest.Mock).mock.calls.find(([ctor]) => ctor === CustomerCompanyProfile)
    expect(profileCreate?.[1]?.parentCompanyId ?? null).toBeNull()
  })

  it('writes nothing when the parent is rejected', async () => {
    mockAssertCompanyParentAssignable.mockRejectedValue(new CrudHttpError(404, { error: 'Parent company not found.' }))
    const em = makeEm(null, null)
    await expect(handler('customers.companies.create').execute(
      { displayName: 'Child Co', tenantId: TENANT_ID, organizationId: ORG_ID, parentCompanyId: PARENT_ID },
      makeCtx(em),
    )).rejects.toMatchObject({ status: 404 })
    expect(em.create).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('customers.companies.update — parent company', () => {
  it('leaves the hierarchy untouched when the payload omits the parent', async () => {
    const profile = makeProfile(PARENT_ID)
    await handler('customers.companies.update').execute({ id: COMPANY_ID, legalName: 'Acme Ltd' }, makeCtx(makeEm(makeCompany(), profile)))
    expect(mockWithCompanyHierarchyLock).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBe(PARENT_ID)
  })

  it('treats re-sending the current parent as a no-op without the lock', async () => {
    const company = makeCompany()
    const profile = makeProfile(PARENT_ID)
    await handler('customers.companies.update').execute({ id: COMPANY_ID, parentCompanyId: PARENT_ID }, makeCtx(makeEm(company, profile)))
    expect(mockWithCompanyHierarchyLock).not.toHaveBeenCalled()
    expect(mockAssertCompanyParentAssignable).not.toHaveBeenCalled()
    expect(company.updatedAt).toBe(LOADED_VERSION)
  })

  it('reparents under the lock, validates the target and bumps the version', async () => {
    const company = makeCompany()
    const profile = makeProfile(PARENT_ID)
    const em = makeEm(company, profile)
    await handler('customers.companies.update').execute({ id: COMPANY_ID, parentCompanyId: OTHER_PARENT_ID }, makeCtx(em))
    expect(mockWithCompanyHierarchyLock).toHaveBeenCalledWith(em, SCOPE, expect.any(Function))
    expect(mockAssertCompanyParentAssignable).toHaveBeenCalledWith(em, SCOPE, COMPANY_ID, OTHER_PARENT_ID)
    expect(profile.parentCompanyId).toBe(OTHER_PARENT_ID)
    expect(company.updatedAt.getTime()).toBeGreaterThan(LOADED_VERSION.getTime())
  })

  it('detaches with null without validating a target', async () => {
    const profile = makeProfile(PARENT_ID)
    await handler('customers.companies.update').execute({ id: COMPANY_ID, parentCompanyId: null }, makeCtx(makeEm(makeCompany(), profile)))
    expect(mockWithCompanyHierarchyLock).toHaveBeenCalledTimes(1)
    expect(mockAssertCompanyParentAssignable).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBeNull()
  })

  it('rejects a stale version under the lock before changing the parent', async () => {
    const profile = makeProfile(PARENT_ID)
    const request = new Request('http://localhost/api/customers/companies', {
      method: 'PUT',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2025-12-31T10:00:00.000Z' },
    })
    await expect(handler('customers.companies.update').execute(
      { id: COMPANY_ID, parentCompanyId: OTHER_PARENT_ID },
      makeCtx(makeEm(makeCompany(), profile), request),
    )).rejects.toMatchObject({ status: 409 })
    expect(mockAssertCompanyParentAssignable).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBe(PARENT_ID)
  })

  it('hands the lock-held snapshots to the audit log instead of re-reading', async () => {
    const em = makeEm(makeCompany(), makeProfile(PARENT_ID))
    const ctx = makeCtx(em)
    const command = handler('customers.companies.update')
    const result = await command.execute({ id: COMPANY_ID, parentCompanyId: OTHER_PARENT_ID }, ctx)
    const findCallsAfterExecute = (em.findOne as jest.Mock).mock.calls.length
    const after = await command.captureAfter?.({ id: COMPANY_ID, parentCompanyId: OTHER_PARENT_ID }, result, ctx)
    expect(after).toMatchObject({ profile: { parentCompanyId: OTHER_PARENT_ID } })
    expect((em.findOne as jest.Mock).mock.calls.length).toBe(findCallsAfterExecute)
  })

  it('restores the previous parent on undo under the lock with replay validation', async () => {
    const company = makeCompany()
    const profile = makeProfile(OTHER_PARENT_ID)
    const em = makeEm(company, profile)
    const before = {
      entity: { ...company },
      profile: { id: 'profile-1', parentCompanyId: PARENT_ID },
      tagIds: [],
      custom: {},
    }
    await handler('customers.companies.update').undo!({ logEntry: { commandPayload: { undo: { before, after: null } } }, ctx: makeCtx(em) } as never)
    expect(mockWithCompanyHierarchyLock).toHaveBeenCalledTimes(1)
    expect(mockAssertCompanyParentAssignable).toHaveBeenCalledWith(em, SCOPE, COMPANY_ID, PARENT_ID)
    expect(profile.parentCompanyId).toBe(PARENT_ID)
  })

  it('turns an invalid restore into a hierarchy conflict and keeps the current parent', async () => {
    mockAssertCompanyParentAssignable.mockRejectedValue(new CrudHttpError(404, { error: 'Parent company not found.' }))
    const company = makeCompany()
    const profile = makeProfile(OTHER_PARENT_ID)
    const before = { entity: { ...company }, profile: { id: 'profile-1', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    await expect(handler('customers.companies.update').undo!({
      logEntry: { commandPayload: { undo: { before, after: null } } },
      ctx: makeCtx(makeEm(company, profile)),
    } as never)).rejects.toMatchObject({ status: 409, body: { code: 'company_hierarchy_conflict' } })
    expect(profile.parentCompanyId).toBe(OTHER_PARENT_ID)
  })

  it('refuses to undo a reparent once another writer moved the company again', async () => {
    const THIRD_PARENT_ID = '66666666-6666-4666-8666-666666666666'
    const company = makeCompany()
    const profile = makeProfile(THIRD_PARENT_ID)
    const before = { entity: { ...company }, profile: { id: 'profile-1', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    const after = { entity: { ...company }, profile: { id: 'profile-1', parentCompanyId: OTHER_PARENT_ID }, tagIds: [], custom: {} }
    await expect(handler('customers.companies.update').undo!({
      logEntry: { commandPayload: { undo: { before, after } } },
      ctx: makeCtx(makeEm(company, profile)),
    } as never)).rejects.toMatchObject({ status: 409, body: { code: 'company_hierarchy_conflict' } })
    expect(mockWithCompanyHierarchyLock).toHaveBeenCalledTimes(1)
    expect(mockAssertCompanyParentAssignable).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBe(THIRD_PARENT_ID)
  })

  it('refuses to redo a reparent once another writer moved the company since the undo', async () => {
    const THIRD_PARENT_ID = '66666666-6666-4666-8666-666666666666'
    const company = makeCompany()
    const profile = makeProfile(THIRD_PARENT_ID)
    const before = { entity: { ...company }, profile: { id: 'profile-1', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    const after = { entity: { ...company }, profile: { id: 'profile-1', parentCompanyId: OTHER_PARENT_ID }, tagIds: [], custom: {} }
    await expect(handler('customers.companies.update').redo!({
      input: { id: COMPANY_ID, parentCompanyId: OTHER_PARENT_ID },
      logEntry: { commandPayload: { undo: { before, after } } },
      ctx: makeCtx(makeEm(company, profile)),
    } as never)).rejects.toMatchObject({ status: 409, body: { code: 'company_hierarchy_conflict' } })
    expect(mockWithCompanyHierarchyLock).toHaveBeenCalledTimes(1)
    expect(mockAssertCompanyParentAssignable).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBe(THIRD_PARENT_ID)
    expect(company.updatedAt).toBe(LOADED_VERSION)
  })

  it('redoes a reparent when the company is still where the undo left it', async () => {
    const company = makeCompany()
    const profile = makeProfile(PARENT_ID)
    const em = makeEm(company, profile)
    const before = { entity: { ...company }, profile: { id: 'profile-1', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    const after = { entity: { ...company }, profile: { id: 'profile-1', parentCompanyId: OTHER_PARENT_ID }, tagIds: [], custom: {} }
    await handler('customers.companies.update').redo!({
      input: { id: COMPANY_ID, parentCompanyId: OTHER_PARENT_ID },
      logEntry: { commandPayload: { undo: { before, after } } },
      ctx: makeCtx(em),
    } as never)
    expect(mockAssertCompanyParentAssignable).toHaveBeenCalledWith(em, SCOPE, COMPANY_ID, OTHER_PARENT_ID)
    expect(profile.parentCompanyId).toBe(OTHER_PARENT_ID)
  })

  it('undoes an unrelated edit without touching a parent that changed since', async () => {
    const company = makeCompany()
    const profile = makeProfile(OTHER_PARENT_ID)
    const before = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'Old', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    const after = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'New', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    await handler('customers.companies.update').undo!({
      logEntry: { commandPayload: { undo: { before, after } } },
      ctx: makeCtx(makeEm(company, profile)),
    } as never)
    expect(mockAssertCompanyParentAssignable).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBe(OTHER_PARENT_ID)
    expect((profile as unknown as { legalName?: string }).legalName).toBe('Old')
  })

  it('keeps a reparent that landed between an unrelated edit and its audit snapshot', async () => {
    const THIRD_PARENT_ID = '66666666-6666-4666-8666-666666666666'
    const company = makeCompany()
    const command = handler('customers.companies.update')
    const before = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'Old', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    const after = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'New', parentCompanyId: THIRD_PARENT_ID }, tagIds: [], custom: {} }
    const log = await command.buildLog!({
      input: { id: COMPANY_ID, legalName: 'New' },
      result: { entityId: COMPANY_ID, updatedAt: LOADED_VERSION },
      snapshots: { before, after },
      ctx: makeCtx(makeEm(company, makeProfile(THIRD_PARENT_ID))),
    } as never) as { payload: { undo: { before: { profile: Record<string, unknown> }; after: { profile: Record<string, unknown> } } } }
    expect(log.payload.undo.before.profile).not.toHaveProperty('parentCompanyId')
    expect(log.payload.undo.after.profile).not.toHaveProperty('parentCompanyId')

    const profile = makeProfile(THIRD_PARENT_ID)
    await command.undo!({ logEntry: { commandPayload: log.payload }, ctx: makeCtx(makeEm(company, profile)) } as never)
    expect(mockWithCompanyHierarchyLock).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBe(THIRD_PARENT_ID)
  })

  it('redoes a form edit that kept the parent without moving the company back', async () => {
    const THIRD_PARENT_ID = '66666666-6666-4666-8666-666666666666'
    const company = makeCompany()
    const profile = makeProfile(THIRD_PARENT_ID)
    const before = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'Old' }, tagIds: [], custom: {} }
    const after = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'New' }, tagIds: [], custom: {} }
    await handler('customers.companies.update').redo!({
      input: { id: COMPANY_ID, legalName: 'New', parentCompanyId: PARENT_ID },
      logEntry: { commandPayload: { undo: { before, after } } },
      ctx: makeCtx(makeEm(company, profile)),
    } as never)
    expect(mockWithCompanyHierarchyLock).not.toHaveBeenCalled()
    expect(mockAssertCompanyParentAssignable).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBe(THIRD_PARENT_ID)
    expect((profile as unknown as { legalName?: string }).legalName).toBe('New')
  })

  it('redoes an edit whose locked log kept the same parent without a conflict', async () => {
    const THIRD_PARENT_ID = '66666666-6666-4666-8666-666666666666'
    const company = makeCompany()
    const profile = makeProfile(THIRD_PARENT_ID)
    const before = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'Old', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    const after = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'New', parentCompanyId: PARENT_ID }, tagIds: [], custom: {} }
    await handler('customers.companies.update').redo!({
      input: { id: COMPANY_ID, legalName: 'New', parentCompanyId: PARENT_ID },
      logEntry: { commandPayload: { undo: { before, after } } },
      ctx: makeCtx(makeEm(company, profile)),
    } as never)
    expect(mockWithCompanyHierarchyLock).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBe(THIRD_PARENT_ID)
    expect((profile as unknown as { legalName?: string }).legalName).toBe('New')
  })

  it('redoes an update logged before the hierarchy without touching the parent', async () => {
    const company = makeCompany()
    const profile = makeProfile(OTHER_PARENT_ID)
    const before = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'Old' }, tagIds: [], custom: {} }
    const after = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'New' }, tagIds: [], custom: {} }
    await handler('customers.companies.update').redo!({
      input: { id: COMPANY_ID, legalName: 'New' },
      logEntry: { commandPayload: { undo: { before, after } } },
      ctx: makeCtx(makeEm(company, profile)),
    } as never)
    expect(mockWithCompanyHierarchyLock).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBe(OTHER_PARENT_ID)
    expect((profile as unknown as { legalName?: string }).legalName).toBe('New')
  })

  it('leaves the parent alone when an older undo payload predates the hierarchy', async () => {
    const company = makeCompany()
    const profile = makeProfile(PARENT_ID)
    const before = { entity: { ...company }, profile: { id: 'profile-1', legalName: 'Old' }, tagIds: [], custom: {} }
    await handler('customers.companies.update').undo!({
      logEntry: { commandPayload: { undo: { before, after: null } } },
      ctx: makeCtx(makeEm(company, profile)),
    } as never)
    expect(mockWithCompanyHierarchyLock).not.toHaveBeenCalled()
    expect(profile.parentCompanyId).toBe(PARENT_ID)
  })
})

describe('customers.companies.delete — child companies', () => {
  it('rejects deleting a parent that still has child companies, inside the lock', async () => {
    mockCountCompanyChildReferences.mockResolvedValue(2)
    const em = makeEm(makeCompany(), makeProfile(null))
    await expect(handler('customers.companies.delete').execute({ query: { id: COMPANY_ID } }, makeCtx(em))).rejects.toMatchObject({
      status: 422,
      body: { code: 'COMPANY_HAS_DEPENDENTS', error: expect.stringContaining('child companies (2)') },
    })
    expect(mockWithCompanyHierarchyLock).toHaveBeenCalledWith(em, SCOPE, expect.any(Function))
    expect(mockCountCompanyChildReferences).toHaveBeenCalledWith(em, SCOPE, COMPANY_ID)
    expect(em.remove).not.toHaveBeenCalled()
  })

  it('flushes the company removal before the hierarchy lock callback returns', async () => {
    mockCountCompanyChildReferences.mockResolvedValue(0)
    const em = makeEm(makeCompany(), makeProfile(null))
    let flushedAfterRemove = false
    mockWithCompanyHierarchyLock.mockImplementationOnce(async (lockEm, _scope, fn) => {
      const value = await fn(lockEm)
      const removeOrder = Math.max(0, ...(em.remove as jest.Mock).mock.invocationCallOrder)
      const flushOrder = Math.max(0, ...(em.flush as jest.Mock).mock.invocationCallOrder)
      flushedAfterRemove = removeOrder > 0 && flushOrder > removeOrder
      return value
    })
    await handler('customers.companies.delete').execute({ query: { id: COMPANY_ID } }, makeCtx(em))
    expect(flushedAfterRemove).toBe(true)
  })

  it('refuses to undo a create while the company has gained children', async () => {
    mockCountCompanyChildReferences.mockResolvedValue(1)
    const em = makeEm(makeCompany(), makeProfile(null))
    await expect(handler('customers.companies.create').undo!({
      logEntry: { resourceId: COMPANY_ID, commandPayload: { undo: { after: { entity: { id: COMPANY_ID }, profile: { id: 'profile-1' } } } } },
      ctx: makeCtx(em),
    } as never)).rejects.toMatchObject({ status: 422 })
    expect(mockWithCompanyHierarchyLock).toHaveBeenCalledTimes(1)
    expect(em.remove).not.toHaveBeenCalled()
  })
})

describe('company snapshots', () => {
  it('loads the custom fields of every interaction in one batched query', async () => {
    const interactionIds = ['77777777-7777-4777-8777-777777777771', '77777777-7777-4777-8777-777777777772', '77777777-7777-4777-8777-777777777773']
    const findMock = findWithDecryption as jest.Mock
    findMock.mockImplementation(async (_em: unknown, ctor: unknown) =>
      ctor === CustomerInteraction
        ? interactionIds.map((id) => ({ id, interactionType: 'call', status: 'done', createdAt: LOADED_VERSION, updatedAt: LOADED_VERSION }))
        : [],
    )
    mockLoadCustomFieldValues.mockImplementation(async (...args: unknown[]) => {
      const opts = args[0] as { entityId: string }
      return opts.entityId === 'customers:customer_interaction' ? { [interactionIds[1]]: { cf_outcome: 'won' } } : {}
    })
    try {
      const em = makeEm(makeCompany(), makeProfile(null))
      const snapshot = await handler('customers.companies.update').prepare!(
        { id: COMPANY_ID, legalName: 'Acme Ltd' },
        makeCtx(em),
      ) as { before: { interactions: Array<{ id: string; custom: Record<string, unknown> }> } }
      const interactionCalls = mockLoadCustomFieldValues.mock.calls
        .map((call) => (call as unknown[])[0] as { entityId: string; recordIds: string[] })
        .filter((opts) => opts.entityId === 'customers:customer_interaction')
      expect(interactionCalls).toHaveLength(1)
      expect(interactionCalls[0].recordIds).toEqual(interactionIds)
      expect(snapshot.before.interactions.map((interaction) => interaction.custom)).toEqual([{}, { outcome: 'won' }, {}])
    } finally {
      findMock.mockImplementation(async () => [])
      mockLoadCustomFieldValues.mockImplementation(async () => ({}))
    }
  })
})
