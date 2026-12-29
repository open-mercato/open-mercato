const defaultTranslate = (_key: string, fallback?: string, params?: Record<string, unknown>) => {
  const template = fallback ?? _key
  if (!params) return template
  return template.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (match, doubleKey, singleKey) => {
    const key = doubleKey ?? singleKey
    if (!key) return match
    const value = params[key]
    return value === undefined ? match : String(value)
  })
}

const mockTranslate = jest.fn(defaultTranslate)

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: mockTranslate,
  }),
}))

const mockFindWithDecryption = jest.fn(async () => [])
const mockFindOneWithDecryption = jest.fn(async (...args: unknown[]): Promise<unknown> => {
  const [manager, entity, where, options] = args as [
    { findOne: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> },
    unknown, unknown, unknown,
  ]
  return manager.findOne(entity, where, options)
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args as []),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args as []),
}))

import '@open-mercato/core/modules/customers/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  CustomerDealPersonLink,
  CustomerEntity,
  CustomerEntityRole,
  CustomerLabelAssignment,
  CustomerPersonCompanyRole,
} from '../../data/entities'

const ORG_ID = 'org-p-1'
const TENANT_ID = 'tenant-p-1'
const PERSON_ID = 'person-1'

function makePersonEntity(): CustomerEntity {
  return {
    id: PERSON_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    kind: 'person',
    displayName: 'Jane Doe',
    description: null,
    ownerUserId: null,
    primaryEmail: null,
    primaryPhone: null,
    status: null,
    lifecycleStage: null,
    source: null,
    nextInteractionAt: null,
    nextInteractionName: null,
    nextInteractionRefId: null,
    nextInteractionIcon: null,
    nextInteractionColor: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  } as unknown as CustomerEntity
}

type OperationLog = Array<{ op: 'findOne' | 'count'; entity: unknown; options?: unknown }>

function makeEm(entity: CustomerEntity, dealLinks: number, opLog: OperationLog = []) {
  const em: any = {
    fork: jest.fn(),
    findOne: jest.fn(async (ctor: any, _where: any, options?: any) => {
      opLog.push({ op: 'findOne', entity: ctor, options })
      if (ctor === CustomerEntity) return entity
      return null
    }),
    find: jest.fn(async () => []),
    count: jest.fn(async (ctor: any) => {
      opLog.push({ op: 'count', entity: ctor })
      return ctor === CustomerDealPersonLink ? dealLinks : 0
    }),
    nativeDelete: jest.fn(async () => undefined),
    remove: jest.fn().mockReturnValue(undefined),
    flush: jest.fn().mockResolvedValue(undefined),
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    persist: jest.fn(),
    getReference: jest.fn((_ctor: any, id: string) => ({ id })),
  }
  em.fork.mockReturnValue(em)
  return em as jest.Mocked<Pick<EntityManager, 'fork' | 'findOne' | 'find' | 'count' | 'nativeDelete' | 'remove' | 'flush' | 'begin' | 'commit' | 'rollback'>>
}

function makeCtx(em: any): CommandRuntimeContext {
  const dataEngine: any = {
    setCustomFields: jest.fn(async () => {}),
    emitOrmEntityEvent: jest.fn(async () => {}),
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => {}),
  }
  return {
    container: {
      resolve: (token: string): any => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        throw new Error(`Unexpected DI token: ${token}`)
      },
    } as any,
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID } as any,
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request: undefined as any,
  }
}

describe('customers.people.delete — dependent guard', () => {
  afterEach(() => {
    jest.clearAllMocks()
    mockFindWithDecryption.mockImplementation(async () => [])
  })

  it('throws 422 with PERSON_HAS_DEPENDENTS when the person is referenced by deals', async () => {
    const entity = makePersonEntity()
    const em = makeEm(entity, 3)
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.people.delete') as CommandHandler
    expect(handler).toBeDefined()

    let captured: unknown
    try {
      await handler.execute({ body: { id: PERSON_ID } }, ctx)
    } catch (err) {
      captured = err
    }

    expect(captured).toBeInstanceOf(CrudHttpError)
    const httpError = captured as CrudHttpError
    expect(httpError.status).toBe(422)
    const body = httpError.body as { error: string; code: string }
    expect(body.code).toBe('PERSON_HAS_DEPENDENTS')
    expect(body.error).toContain('linked deals')
    expect(body.error).toContain('3')
    expect(em.remove).not.toHaveBeenCalled()
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('proceeds past the guard when there are no deal links', async () => {
    const entity = makePersonEntity()
    const em = makeEm(entity, 0)
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.people.delete') as CommandHandler

    let captured: unknown
    try {
      await handler.execute({ body: { id: PERSON_ID } }, ctx)
    } catch (err) {
      captured = err
    }

    if (captured instanceof CrudHttpError) {
      expect(captured.body).not.toMatchObject({ code: 'PERSON_HAS_DEPENDENTS' })
    }
    expect(em.count).toHaveBeenCalledWith(CustomerDealPersonLink, { person: entity })
  })

  it('removes the person\'s label assignments with the person and returns them for undo', async () => {
    const entity = makePersonEntity()
    const em = makeEm(entity, 0)
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.people.delete') as CommandHandler
    const createdAt = new Date('2026-01-01T00:00:00.000Z')
    mockFindWithDecryption.mockImplementation((async (_em: unknown, ctor: unknown) =>
      ctor === CustomerLabelAssignment
        ? [{ id: 'la-1', label: { id: 'label-1' }, userId: 'user-2', createdAt }]
        : []) as unknown as () => Promise<never[]>)

    const result = await handler.execute({ body: { id: PERSON_ID } }, ctx)

    expect(em.nativeDelete).toHaveBeenCalledWith(CustomerLabelAssignment, {
      id: { $in: ['la-1'] },
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    expect(result).toEqual({
      entityId: PERSON_ID,
      labelAssignments: [{ id: 'la-1', labelId: 'label-1', userId: 'user-2', createdAt }],
    })
  })

  it('removes company roles before deleting a person and captures the removed rows', async () => {
    const entity = makePersonEntity()
    const em = makeEm(entity, 0)
    const handler = commandRegistry.get('customers.people.delete') as CommandHandler
    const createdAt = new Date('2026-01-01T00:00:00.000Z')
    const role = { id: 'role-1', personEntity: entity, companyEntity: { id: 'company-1' }, roleValue: 'buyer', createdAt }
    mockFindWithDecryption.mockImplementation((async (_em: unknown, ctor: unknown) =>
      ctor === CustomerPersonCompanyRole ? [role] : []) as unknown as () => Promise<never[]>)

    const result = await handler.execute({ body: { id: PERSON_ID } }, makeCtx(em))

    expect(em.nativeDelete).toHaveBeenCalledWith(CustomerPersonCompanyRole, {
      id: { $in: [role.id] },
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    expect(result).toMatchObject({
      dependencies: {
        roles: [{ id: role.id, personId: PERSON_ID, companyId: 'company-1', roleValue: 'buyer', createdAt }],
      },
    })
  })

  it('removes both company roles and entity roles before deleting a person and captures them for undo', async () => {
    const entity = makePersonEntity()
    const em = makeEm(entity, 0)
    const handler = commandRegistry.get('customers.people.delete') as CommandHandler
    const createdAt = new Date('2026-01-01T00:00:00.000Z')
    const updatedAt = new Date('2026-01-02T00:00:00.000Z')
    const companyRole = { id: 'role-1', personEntity: entity, companyEntity: { id: 'company-1' }, roleValue: 'buyer', createdAt }
    const entityRole = {
      id: 'entity-role-1',
      entityType: 'person',
      entityId: PERSON_ID,
      userId: 'staff-1',
      roleType: 'account_owner',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      createdAt,
      updatedAt,
      deletedAt: null,
    }
    mockFindWithDecryption.mockImplementation((async (_em: unknown, ctor: unknown) => {
      if (ctor === CustomerPersonCompanyRole) return [companyRole]
      if (ctor === CustomerEntityRole) return [entityRole]
      return []
    }) as unknown as () => Promise<never[]>)

    const result = await handler.execute({ body: { id: PERSON_ID } }, makeCtx(em))

    expect(em.nativeDelete).toHaveBeenCalledWith(CustomerPersonCompanyRole, {
      id: { $in: [companyRole.id] },
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    expect(em.nativeDelete).toHaveBeenCalledWith(CustomerEntityRole, {
      id: { $in: [entityRole.id] },
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
    expect(result).toMatchObject({
      dependencies: {
        roles: [{ id: companyRole.id, personId: PERSON_ID, companyId: 'company-1', roleValue: 'buyer', createdAt }],
        entityRoles: [{
          id: entityRole.id,
          entityType: 'person',
          entityId: PERSON_ID,
          userId: 'staff-1',
          roleType: 'account_owner',
          createdAt,
          updatedAt,
          deletedAt: null,
        }],
      },
    })
  })

  it('writes a non-replayable audit log when deleting an already-anonymized person and blocks undo over anonymized records', async () => {
    const entity = makePersonEntity()
    entity.anonymizedAt = new Date('2026-05-01T00:00:00.000Z')
    const em = makeEm(entity, 0)
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.people.delete') as CommandHandler

    const result = await handler.execute({ body: { id: PERSON_ID } }, ctx)
    expect(result).toMatchObject({ entityId: PERSON_ID, anonymized: true })

    const log = await handler.buildLog!({
      input: { body: { id: PERSON_ID } },
      result,
      ctx,
      snapshots: {
        before: {
          entity: { id: PERSON_ID, tenantId: TENANT_ID, organizationId: ORG_ID, displayName: 'Anonymized person' },
        },
      },
    })
    expect(log).toMatchObject({
      replayable: false,
      resourceKind: 'customers.person',
      resourceId: PERSON_ID,
    })
    expect(log).not.toHaveProperty('payload')
    expect(log).not.toHaveProperty('snapshotBefore')

    await expect(
      handler.undo!({
        input: undefined,
        ctx,
        logEntry: {
          commandPayload: {
            undo: {
              before: {
                entity: {
                  id: PERSON_ID,
                  organizationId: ORG_ID,
                  tenantId: TENANT_ID,
                  displayName: 'Original Name',
                  description: null,
                  ownerUserId: null,
                  createdByUserId: null,
                  primaryEmail: 'original@example.com',
                  primaryPhone: null,
                  status: null,
                  lifecycleStage: null,
                  source: null,
                  nextInteractionAt: null,
                  nextInteractionName: null,
                  nextInteractionRefId: null,
                  nextInteractionIcon: null,
                  nextInteractionColor: null,
                  isActive: true,
                },
                profile: { id: 'profile-1' },
                companies: [],
                addresses: [],
                comments: [],
                deals: [],
                activities: [],
                todos: [],
                interactions: [],
                tagIds: [],
              },
            },
          },
        } as any,
      }),
    ).rejects.toMatchObject({ status: 409 })
  })
})

describe('customers.people.delete — row lock (issue #7613)', () => {
  afterEach(() => jest.clearAllMocks())

  it('locks the entity row with PESSIMISTIC_WRITE before any dependent check or child cleanup', async () => {
    const entity = makePersonEntity()
    const opLog: OperationLog = []
    const em = makeEm(entity, 0, opLog)
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.people.delete') as CommandHandler

    await handler.execute({ body: { id: PERSON_ID } }, ctx)

    // The transaction must open before any row is touched, so a concurrent
    // insert of a child row (e.g. a label assignment) blocks on the lock
    // instead of racing the final delete with a 409 FOREIGN_KEY_VIOLATION.
    expect(em.begin).toHaveBeenCalledTimes(1)
    const lockIndex = opLog.findIndex((entry) =>
      entry.op === 'findOne' && entry.entity === CustomerEntity
      && (entry.options as { lockMode?: LockMode } | undefined)?.lockMode === LockMode.PESSIMISTIC_WRITE)
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    // The dependent-links count (and every later child read/cleanup) happens
    // strictly after the lock is acquired.
    const dealLinksIndex = opLog.findIndex((entry) => entry.op === 'count' && entry.entity === CustomerDealPersonLink)
    expect(dealLinksIndex).toBeGreaterThan(lockIndex)
    expect(em.commit).toHaveBeenCalledTimes(1)
    expect(em.rollback).not.toHaveBeenCalled()
  })

  it('rolls back without deleting anything when a concurrent deal link already exists under the lock', async () => {
    const entity = makePersonEntity()
    const opLog: OperationLog = []
    const em = makeEm(entity, 1, opLog)
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.people.delete') as CommandHandler

    await expect(handler.execute({ body: { id: PERSON_ID } }, ctx)).rejects.toBeInstanceOf(CrudHttpError)

    const lockIndex = opLog.findIndex((entry) =>
      entry.op === 'findOne' && entry.entity === CustomerEntity
      && (entry.options as { lockMode?: LockMode } | undefined)?.lockMode === LockMode.PESSIMISTIC_WRITE)
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    const dealLinksIndex = opLog.findIndex((entry) => entry.op === 'count' && entry.entity === CustomerDealPersonLink)
    expect(dealLinksIndex).toBeGreaterThan(lockIndex)
    expect(em.remove).not.toHaveBeenCalled()
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
  })
})

describe('customers.people.delete & update — localized not-found error (#12620)', () => {
  afterEach(() => {
    jest.clearAllMocks()
    mockTranslate.mockImplementation(defaultTranslate)
  })

  it.each([
    ['English', 'Person not found'],
    ['Polish', 'Nie znaleziono osoby'],
  ])('returns the translated person_not_found error from customers.people.delete in %s', async (_label, localized) => {
    mockTranslate.mockImplementation((key: string, fallback?: string) =>
      key === 'customers.errors.person_not_found' ? localized : fallback ?? key,
    )
    const em = makeEm(null as unknown as CustomerEntity, 0)
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.people.delete') as CommandHandler

    await expect(handler.execute({ body: { id: PERSON_ID } }, ctx)).rejects.toMatchObject({
      status: 404,
      body: { error: localized },
    })
    expect(mockTranslate).toHaveBeenCalledWith('customers.errors.person_not_found', 'Person not found')
  })

  it.each([
    ['English', 'Person not found'],
    ['Polish', 'Nie znaleziono osoby'],
  ])('returns the translated person_not_found error from customers.people.update in %s', async (_label, localized) => {
    mockTranslate.mockImplementation((key: string, fallback?: string) =>
      key === 'customers.errors.person_not_found' ? localized : fallback ?? key,
    )
    const em = makeEm(null as unknown as CustomerEntity, 0)
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.people.update') as CommandHandler

    await expect(
      handler.execute({ id: '11111111-1111-4111-8111-111111111111', firstName: 'Jane' }, ctx),
    ).rejects.toMatchObject({
      status: 404,
      body: { error: localized },
    })
    expect(mockTranslate).toHaveBeenCalledWith('customers.errors.person_not_found', 'Person not found')
  })
})
