jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string, params?: Record<string, unknown>) => {
      const template = fallback ?? _key
      if (!params) return template
      return template.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (match, doubleKey, singleKey) => {
        const key = doubleKey ?? singleKey
        if (!key) return match
        const value = params[key]
        return value === undefined ? match : String(value)
      })
    },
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
  CustomerCompanyBilling,
  CustomerEntity,
  CustomerPersonCompanyLink,
  CustomerPersonCompanyRole,
  CustomerDealCompanyLink,
  CustomerPersonProfile,
  CustomerCompanyLink,
} from '../../data/entities'

const ORG_ID = 'org-co-1'
const TENANT_ID = 'tenant-co-1'
const COMPANY_ID = 'company-1'

function makeCompanyEntity(): CustomerEntity {
  return {
    id: COMPANY_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    kind: 'company',
    displayName: 'Acme Corp',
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
    personProfile: undefined,
    companyProfile: undefined,
    addresses: [] as any,
    activities: [] as any,
    comments: [] as any,
    tagAssignments: [] as any,
    todoLinks: [] as any,
    dealPersonLinks: [] as any,
    dealCompanyLinks: [] as any,
    companyMembers: [] as any,
  } as unknown as CustomerEntity
}

type Counts = {
  personLinks?: number
  dealLinks?: number
  directPeople?: number
  softDeletedPersonLinks?: number
  relationships?: number
  removedRelationships?: number
}

function isSoftDeletedLinkFilter(where: unknown): boolean {
  if (typeof where !== 'object' || where === null) return false
  const deletedAt = (where as { deletedAt?: unknown }).deletedAt
  return typeof deletedAt === 'object' && deletedAt !== null && '$ne' in deletedAt
}

type OperationLog = Array<{ op: 'findOne' | 'count'; entity: unknown; options?: unknown }>

function makeEm(entity: CustomerEntity, counts: Counts = {}, opLog: OperationLog = []): jest.Mocked<Pick<EntityManager,
  'fork' | 'findOne' | 'find' | 'count' | 'execute' | 'nativeDelete' | 'nativeUpdate' | 'remove' | 'flush' | 'transactional' | 'create' | 'persist' | 'getReference'
>> {
  let residualSoftDeletedLinks = counts.softDeletedPersonLinks ?? 0
  let companyRemoved = false
  const em: any = {
    fork: jest.fn().mockReturnThis(),
    execute: jest.fn(async (sql: string) => {
      if (sql.includes("current_setting('lock_timeout')")) return [{ previous: '0' }]
      if (sql.includes("set_config('lock_timeout'") || sql.includes('pg_advisory_xact_lock')) return []
      throw new Error(`[internal] Unexpected test SQL: ${sql}`)
    }),
    findOne: jest.fn(async (ctor: any, _where: any, options?: any) => {
      opLog.push({ op: 'findOne', entity: ctor, options })
      if (ctor === CustomerEntity) return entity
      return null
    }),
    find: jest.fn(async () => []),
    count: jest.fn(async (ctor: any, where?: any) => {
      opLog.push({ op: 'count', entity: ctor })
      if (ctor === CustomerPersonCompanyLink) return counts.personLinks ?? 0
      if (ctor === CustomerDealCompanyLink) return counts.dealLinks ?? 0
      if (ctor === CustomerPersonProfile) return counts.directPeople ?? 0
      if (ctor === CustomerCompanyLink) return (where?.deletedAt === null ? counts.relationships : counts.removedRelationships) ?? 0
      return 0
    }),
    nativeDelete: jest.fn(async (ctor: any, where: any) => {
      if (ctor === CustomerPersonCompanyLink && isSoftDeletedLinkFilter(where)) {
        residualSoftDeletedLinks = 0
      }
      return undefined
    }),
    nativeUpdate: jest.fn(async () => undefined),
    remove: jest.fn(() => {
      companyRemoved = true
    }),
    flush: jest.fn().mockResolvedValue(undefined),
    // Postgres enforces `customer_person_company_links_company_entity_id_foreign` at commit,
    // so removing the company entity while a soft-deleted link row survives fails the
    // transaction — the HTTP 500 reported in #5965.
    transactional: jest.fn(async (fn: any) => {
      const result = await fn(em)
      if (companyRemoved && residualSoftDeletedLinks > 0) {
        throw new Error(
          'update or delete on table "customer_entities" violates foreign key constraint "customer_person_company_links_company_entity_id_foreign"',
        )
      }
      return result
    }),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
    create: jest.fn((_ctor: any, data: any) => ({ id: 'new-id', ...data })),
    persist: jest.fn(),
    getReference: jest.fn((_ctor: any, id: string) => ({ id })),
  }
  return em
}

function makeCtx(em: any): CommandRuntimeContext {
  const queue: any[] = []
  const dataEngine: any = {
    setCustomFields: jest.fn(async () => {}),
    emitOrmEntityEvent: jest.fn(async () => {}),
    markOrmEntityChange: jest.fn((entry: any) => { if (entry?.entity) queue.push(entry) }),
    flushOrmEntityChanges: jest.fn(async () => {
      while (queue.length) await dataEngine.emitOrmEntityEvent(queue.shift())
    }),
  }
  return {
    container: {
      resolve: (token: string): any => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        if (token === 'rbacService') return { userHasAllFeaturesWithEntityManager: jest.fn(async () => true) }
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

describe('customers.companies.delete — dependent guard', () => {
  afterEach(() => jest.clearAllMocks())

  it('deletes a dependent-free company without raising', async () => {
    const entity = makeCompanyEntity()
    const em = makeEm(entity, { personLinks: 0, dealLinks: 0, directPeople: 0 })
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler
    expect(handler).toBeDefined()

    await handler.execute({ body: { id: COMPANY_ID } }, ctx)

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(em.execute).toHaveBeenCalledWith(
      expect.stringContaining('pg_advisory_xact_lock'), [`customers:company-hierarchy:${TENANT_ID}:${ORG_ID}`],
    )
    expect(em.remove).toHaveBeenCalledWith(entity)
  })

  it('removes company roles and billing in the delete transaction and captures both for undo', async () => {
    const entity = makeCompanyEntity()
    const em = makeEm(entity)
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler
    const createdAt = new Date('2026-01-01T00:00:00.000Z')
    const updatedAt = new Date('2026-02-01T00:00:00.000Z')
    const billing = {
      id: 'billing-1', bankName: 'Test bank', bankAccountMasked: '****1234',
      paymentTerms: 'net 30', preferredCurrency: 'EUR', createdAt, updatedAt,
    }
    const role = { id: 'role-1', personEntity: { id: 'person-1' }, companyEntity: entity, roleValue: 'buyer', createdAt }
    mockFindWithDecryption.mockImplementation((async (_em: unknown, ctor: unknown) =>
      ctor === CustomerPersonCompanyRole ? [role] : []) as unknown as () => Promise<never[]>)
    mockFindOneWithDecryption.mockImplementation(async (manager, ctor, where, options) => {
      if (ctor === CustomerCompanyBilling) return billing
      return (manager as EntityManager).findOne(ctor as typeof CustomerEntity, where as object, options as object)
    })

    try {
      const result = await handler.execute({ body: { id: COMPANY_ID } }, makeCtx(em))

      expect(em.nativeDelete).toHaveBeenCalledWith(CustomerPersonCompanyRole, {
        id: { $in: [role.id] },
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      })
      expect(em.nativeDelete).toHaveBeenCalledWith(CustomerCompanyBilling, {
        id: billing.id,
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
      })
      expect(result).toMatchObject({
        dependencies: {
          roles: [{ id: role.id, personId: 'person-1', companyId: COMPANY_ID, roleValue: 'buyer', createdAt }],
          billing,
        },
      })
    } finally {
      mockFindWithDecryption.mockImplementation(async () => [])
      mockFindOneWithDecryption.mockImplementation(async (manager, ctor, where, options) =>
        (manager as EntityManager).findOne(ctor as typeof CustomerEntity, where as object, options as object))
    }
  })

  it('removes residual soft-deleted person links so the company delete does not break the foreign key', async () => {
    const entity = makeCompanyEntity()
    const em = makeEm(entity, { personLinks: 0, softDeletedPersonLinks: 1 })
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler

    await expect(handler.execute({ body: { id: COMPANY_ID } }, ctx)).resolves.toEqual({
      entityId: COMPANY_ID,
      labelAssignments: [],
      relationshipTypes: { before: [], after: [], changed: false },
    })

    expect(em.nativeDelete).toHaveBeenCalledWith(CustomerPersonCompanyLink, {
      company: entity,
      deletedAt: { $ne: null },
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
  })

  it('never hard-deletes active person links — the 422 guard runs before any cleanup', async () => {
    const entity = makeCompanyEntity()
    const em = makeEm(entity, { personLinks: 1, softDeletedPersonLinks: 1 })
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler

    await expect(handler.execute({ body: { id: COMPANY_ID } }, ctx)).rejects.toBeInstanceOf(CrudHttpError)

    expect(em.nativeDelete).not.toHaveBeenCalledWith(CustomerPersonCompanyLink, expect.anything())
  })

  it('throws 422 with a "linked persons" blocker when person links are active', async () => {
    const entity = makeCompanyEntity()
    const em = makeEm(entity, { personLinks: 1 })
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler

    let captured: unknown
    try {
      await handler.execute({ body: { id: COMPANY_ID } }, ctx)
    } catch (err) {
      captured = err
    }
    expect(captured).toBeInstanceOf(CrudHttpError)
    const httpError = captured as CrudHttpError
    expect(httpError.status).toBe(422)
    const body = httpError.body as { error: string; code: string }
    expect(body.code).toBe('COMPANY_HAS_DEPENDENTS')
    expect(body.error).toContain('linked persons')
    expect(em.remove).not.toHaveBeenCalled()
  })

  it('throws 422 with a "linked deals" blocker when deal links are active', async () => {
    const entity = makeCompanyEntity()
    const em = makeEm(entity, { dealLinks: 2 })
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler

    let captured: unknown
    try {
      await handler.execute({ body: { id: COMPANY_ID } }, ctx)
    } catch (err) {
      captured = err
    }
    expect(captured).toBeInstanceOf(CrudHttpError)
    const httpError = captured as CrudHttpError
    expect(httpError.status).toBe(422)
    const body = httpError.body as { error: string; code: string }
    expect(body.code).toBe('COMPANY_HAS_DEPENDENTS')
    expect(body.error).toContain('linked deals')
    expect(body.error).toContain('2')
  })

  it('lists every blocker when more than one dependent class is active', async () => {
    const entity = makeCompanyEntity()
    const em = makeEm(entity, { personLinks: 1, dealLinks: 2, directPeople: 3 })
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler

    let captured: unknown
    try {
      await handler.execute({ body: { id: COMPANY_ID } }, ctx)
    } catch (err) {
      captured = err
    }
    expect(captured).toBeInstanceOf(CrudHttpError)
    const httpError = captured as CrudHttpError
    const body = httpError.body as { error: string; code: string }
    expect(body.error).toContain('linked persons')
    expect(body.error).toContain('linked deals')
    expect(body.error).toContain('persons whose primary company')
    expect(body.error).toContain('1')
    expect(body.error).toContain('2')
    expect(body.error).toContain('3')
  })
})

describe('customers.companies.delete — company relationships', () => {
  afterEach(() => jest.clearAllMocks())

  it('blocks the delete with a "company relationships" blocker while active relationships exist', async () => {
    const entity = makeCompanyEntity()
    const em = makeEm(entity, { relationships: 3 })
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler

    await expect(handler.execute({ body: { id: COMPANY_ID } }, makeCtx(em))).rejects.toMatchObject({
      status: 422,
      body: { code: 'COMPANY_HAS_DEPENDENTS', error: expect.stringContaining('company relationships (3)') },
    })
    expect(em.count).toHaveBeenCalledWith(CustomerCompanyLink, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      deletedAt: null,
      $or: [{ sourceCompanyEntityId: COMPANY_ID }, { targetCompanyEntityId: COMPANY_ID }],
    })
    expect(em.nativeDelete).not.toHaveBeenCalledWith(CustomerCompanyLink, expect.anything())
    expect(em.remove).not.toHaveBeenCalled()
  })

  it('hard-deletes only soft-deleted relationship rows so the company foreign keys let it go', async () => {
    const entity = makeCompanyEntity()
    const em = makeEm(entity)
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler

    await handler.execute({ body: { id: COMPANY_ID } }, makeCtx(em))

    expect(em.nativeDelete).toHaveBeenCalledWith(CustomerCompanyLink, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      deletedAt: { $ne: null },
      $or: [{ sourceCompanyEntityId: COMPANY_ID }, { targetCompanyEntityId: COMPANY_ID }],
    })
    expect(em.remove).toHaveBeenCalledWith(entity)
  })

  it('refuses to undo a company create while the company has active relationships', async () => {
    const entity = makeCompanyEntity()
    const em = makeEm(entity, { relationships: 1 })
    const handler = commandRegistry.get('customers.companies.create') as CommandHandler

    await expect(handler.undo!({
      logEntry: { resourceId: COMPANY_ID, commandPayload: { undo: { after: { entity: { id: COMPANY_ID }, profile: { id: 'profile-1' } } } } },
      ctx: makeCtx(em),
    } as never)).rejects.toMatchObject({
      status: 422,
      body: { code: 'COMPANY_HAS_DEPENDENTS', error: expect.stringContaining('company relationships (1)') },
    })
    expect(em.remove).not.toHaveBeenCalled()
  })

  it('needs the company manage feature to undo a create that would purge removed relationships', async () => {
    const em = makeEm(makeCompanyEntity(), { removedRelationships: 1 })
    const ctx = makeCtx(em)
    const resolve = ctx.container.resolve.bind(ctx.container)
    const userHasAllFeaturesWithEntityManager = jest.fn(async () => false)
    ctx.container = {
      resolve: (token: string) => (token === 'rbacService' ? { userHasAllFeaturesWithEntityManager } : resolve(token)),
    } as never
    const handler = commandRegistry.get('customers.companies.create') as CommandHandler

    await expect(handler.undo!({
      logEntry: { resourceId: COMPANY_ID, commandPayload: { undo: { after: { entity: { id: COMPANY_ID }, profile: { id: 'profile-1' } } } } },
      ctx,
    } as never)).rejects.toMatchObject({ status: 403 })
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalled()
    expect(em.nativeDelete).not.toHaveBeenCalledWith(CustomerCompanyLink, expect.anything())
    expect(em.remove).not.toHaveBeenCalled()
  })
})

describe('customers.companies.delete — row lock (issue #7613)', () => {
  afterEach(() => jest.clearAllMocks())

  function findLockIndex(opLog: OperationLog): number {
    return opLog.findIndex((entry) =>
      entry.op === 'findOne' && entry.entity === CustomerEntity
      && (entry.options as { lockMode?: LockMode } | undefined)?.lockMode === LockMode.PESSIMISTIC_WRITE)
  }

  it('locks the entity row with PESSIMISTIC_WRITE before any dependent check or child cleanup', async () => {
    const entity = makeCompanyEntity()
    const opLog: OperationLog = []
    const em = makeEm(entity, { personLinks: 0, dealLinks: 0, directPeople: 0 }, opLog)
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler

    await handler.execute({ body: { id: COMPANY_ID } }, ctx)

    // The row lock must be acquired before any dependent count or child
    // cleanup, so a concurrent insert of a child row (label assignment,
    // person link, deal link, direct person, etc.) serializes behind this
    // transaction instead of racing the final delete with a 409
    // FOREIGN_KEY_VIOLATION.
    const lockIndex = findLockIndex(opLog)
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    const personLinksIndex = opLog.findIndex((entry) => entry.op === 'count' && entry.entity === CustomerPersonCompanyLink)
    const dealLinksIndex = opLog.findIndex((entry) => entry.op === 'count' && entry.entity === CustomerDealCompanyLink)
    const directPeopleIndex = opLog.findIndex((entry) => entry.op === 'count' && entry.entity === CustomerPersonProfile)
    expect(personLinksIndex).toBeGreaterThan(lockIndex)
    expect(dealLinksIndex).toBeGreaterThan(lockIndex)
    expect(directPeopleIndex).toBeGreaterThan(lockIndex)
    expect(em.remove).toHaveBeenCalledWith(entity)
  })

  it('aborts without mutating anything when a concurrent person link already exists under the lock', async () => {
    const entity = makeCompanyEntity()
    const opLog: OperationLog = []
    const em = makeEm(entity, { personLinks: 1 }, opLog)
    const ctx = makeCtx(em)
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler

    await expect(handler.execute({ body: { id: COMPANY_ID } }, ctx)).rejects.toBeInstanceOf(CrudHttpError)

    const lockIndex = findLockIndex(opLog)
    expect(lockIndex).toBeGreaterThanOrEqual(0)
    const personLinksIndex = opLog.findIndex((entry) => entry.op === 'count' && entry.entity === CustomerPersonCompanyLink)
    expect(personLinksIndex).toBeGreaterThan(lockIndex)
    expect(em.remove).not.toHaveBeenCalled()
    expect(em.nativeDelete).not.toHaveBeenCalled()
    expect(em.nativeUpdate).not.toHaveBeenCalled()
  })
})
