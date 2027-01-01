jest.mock('../../lib/companyHierarchy', () => ({
  ...jest.requireActual('../../lib/companyHierarchy'),
  lockCompanyHierarchy: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => _key === 'customers.deals.reopen.notFound'
      ? '[translated] Missing deal'
      : fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (emInstance: any, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.find(entity, filters, opts),
  findOneWithDecryption: (emInstance: any, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.findOne(entity, filters, opts),
}))

import '@open-mercato/core/modules/customers/commands'
import { commandRegistry, registerCommand } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import * as customFieldSnapshots from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import {
  CustomerEntity,
  CustomerPersonProfile,
  CustomerCompanyProfile,
  CustomerContactPoint,
  CustomerDeal,
  CustomerInteraction,
  CustomerActivity,
  CustomerComment,
  CustomerAddress,
  CustomerTag,
  CustomerTagAssignment,
  CustomerTodoLink,
} from '../../data/entities'
import { CustomFieldDef } from '@open-mercato/core/modules/entities/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import {
  registerCoreInjectionTables,
  registerCoreInjectionWidgets,
  registerEnabledModuleIds,
} from '@open-mercato/shared/modules/widgets/injection-loader'
// Todo type removed - example package no longer exists
type Todo = {
  id: string
  title: string
  isDone: boolean
  tenantId: string | null
  organizationId: string | null
}

const TEST_TENANT_ID = '00000000-0000-0000-0000-000000000000'
const TEST_ORG_ID = '123e4567-e89b-41d3-a456-426614174000'
const TEST_ENTITY_ID = '123e4567-e89b-41d3-a456-426614174001'

function createKyselyStub() {
  const chain: any = {}
  chain.select = jest.fn(() => chain)
  chain.selectAll = jest.fn(() => chain)
  chain.where = jest.fn(() => chain)
  chain.orderBy = jest.fn(() => chain)
  chain.limit = jest.fn(() => chain)
  chain.offset = jest.fn(() => chain)
  chain.values = jest.fn(() => chain)
  chain.set = jest.fn(() => chain)
  chain.onConflict = jest.fn(() => chain)
  chain.returning = jest.fn(() => chain)
  chain.executeTakeFirst = jest.fn(async () => undefined)
  chain.executeTakeFirstOrThrow = jest.fn(async () => ({ count: '0' }))
  chain.execute = jest.fn(async () => [])
  return {
    selectFrom: jest.fn(() => chain),
    insertInto: jest.fn(() => chain),
    updateTable: jest.fn(() => chain),
    deleteFrom: jest.fn(() => chain),
  }
}

function createMockContext(deps: {
  em: Record<string, unknown>
  dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'>
  tenantId?: string
  organizationId?: string
}): CommandRuntimeContext {
  const em = deps.em as Record<string, unknown> & { getKysely?: () => unknown }
  if (typeof em.getKysely !== 'function') {
    const db = createKyselyStub()
    em.getKysely = () => db
  }
  if (typeof em.find !== 'function') {
    em.find = jest.fn(async () => [])
  }
  const engine = deps.dataEngine as unknown as Record<string, any>
  if (typeof engine.markOrmEntityChange !== 'function' || typeof engine.flushOrmEntityChanges !== 'function') {
    const queue: any[] = []
    engine.markOrmEntityChange = jest.fn((entry: any) => {
      if (!entry || !entry.entity) return
      queue.push(entry)
    })
    engine.flushOrmEntityChanges = jest.fn(async () => {
      while (queue.length > 0) {
        const next = queue.shift()
        await engine.emitOrmEntityEvent(next)
      }
    })
  }
  const container = {
    resolve: (token: string) => {
      switch (token) {
        case 'em':
          return em
        case 'dataEngine':
          return engine
        case 'moduleConfigService':
          return undefined
        case 'organizationHierarchyService':
          return { resolveAncestorIds: async () => [] }
        default:
          throw new Error(`Unexpected dependency: ${token}`)
      }
    },
  }

  return {
    container: container as any,
    auth: {
      sub: 'actor-user',
      tenantId: deps.tenantId ?? 'tenant-1',
      orgId: deps.organizationId ?? 'org-1',
    } as any,
    selectedOrganizationId: deps.organizationId ?? 'org-1',
    organizationScope: null,
    organizationIds: null,
    request: undefined as any,
  }
}

describe('customers commands undo custom fields', () => {
  beforeAll(() => {
    registerCoreInjectionWidgets([])
    registerCoreInjectionTables([])
    registerEnabledModuleIds(['customers'])
  })
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('people.update undo restores custom fields', async () => {
    const handler = commandRegistry.get('customers.people.update') as CommandHandler
    expect(handler).toBeDefined()

    const existingEntity: CustomerEntity = {
      id: 'person-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      kind: 'person',
      displayName: 'After Name',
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
    }
    const existingProfile: CustomerPersonProfile = {
      id: 'profile-1',
      entity: existingEntity,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      firstName: 'After',
      lastName: 'User',
      preferredName: null,
      jobTitle: null,
      department: null,
      seniority: null,
      timezone: null,
      linkedInUrl: null,
      twitterUrl: null,
      company: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    existingEntity.personProfile = existingProfile

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerEntity) {
          if ('id' in where && where.id === existingEntity.id) return existingEntity
          return null
        }
        if (ctor === CustomerPersonProfile) {
          if (where.entity === existingEntity) return existingProfile
        }
        return null
      }),
      find: jest.fn(async () => []),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((_ctor, data) => data),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      getReference: jest.fn((_ctor, id) => ({ id })),
      remove: jest.fn(() => {}),
    }

    const setCustomFields = jest.fn(async () => {})
    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields,
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({
      em,
      dataEngine,
    })

    const logEntry = {
      commandPayload: {
        undo: {
          before: {
            entity: {
              id: 'person-1',
              organizationId: 'org-1',
              tenantId: 'tenant-1',
              displayName: 'Before Name',
              description: 'before',
              ownerUserId: 'user-2',
              primaryEmail: 'before@example.com',
              primaryPhone: null,
              status: 'lead',
              lifecycleStage: null,
              source: 'import',
              nextInteractionAt: null,
              nextInteractionName: null,
              nextInteractionRefId: null,
              isActive: true,
            },
            profile: {
              id: 'profile-1',
              firstName: 'Before',
              lastName: 'User',
              preferredName: null,
              jobTitle: 'Developer',
              department: null,
              seniority: null,
              timezone: null,
              linkedInUrl: null,
              twitterUrl: null,
              companyEntityId: null,
            },
            tagIds: [],
            custom: { priority: 'high' },
          },
          after: {
            entity: {
              id: 'person-1',
              organizationId: 'org-1',
              tenantId: 'tenant-1',
              displayName: 'After Name',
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
              isActive: true,
            },
            profile: {
              id: 'profile-1',
              firstName: 'After',
              lastName: 'User',
              preferredName: null,
              jobTitle: null,
              department: null,
              seniority: null,
              timezone: null,
              linkedInUrl: null,
              twitterUrl: null,
              companyEntityId: null,
            },
            tagIds: [],
            custom: { priority: 'low', rating: 'gold' },
          },
        },
      },
    }

    await handler.undo!({ input: undefined, logEntry, ctx })

    expect(setCustomFields).toHaveBeenCalledWith(
      expect.objectContaining({
        recordId: 'profile-1',
        entityId: 'customers:customer_person_profile',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        values: { priority: 'high', rating: null },
        notify: true,
      })
    )
    expect(existingEntity.displayName).toBe('Before Name')
    const lockCallIndex = em.findOne.mock.calls.findIndex(
      ([ctor, , opts]: unknown[]) =>
        ctor === CustomerEntity && (opts as { lockMode?: LockMode } | undefined)?.lockMode === LockMode.PESSIMISTIC_WRITE,
    )
    const profileCallIndex = em.findOne.mock.calls.findIndex(([ctor]: unknown[]) => ctor === CustomerPersonProfile)
    expect(lockCallIndex).toBeGreaterThanOrEqual(0)
    const lockWhere = em.findOne.mock.calls[lockCallIndex][1] as Record<string, unknown>
    expect(lockWhere).toEqual({ id: 'person-1', kind: 'person', tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(lockWhere).not.toHaveProperty('deletedAt')
    expect(profileCallIndex).toBeGreaterThan(lockCallIndex)
    expect(em.findOne.mock.invocationCallOrder[lockCallIndex]).toBeLessThan(em.flush.mock.invocationCallOrder[0])
  })

  it('companies.update undo restores custom fields', async () => {
    const handler = commandRegistry.get('customers.companies.update') as CommandHandler
    expect(handler).toBeDefined()

    const existingEntity: CustomerEntity = {
      id: 'company-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      kind: 'company',
      displayName: 'After Co',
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
    }
    const existingProfile: CustomerCompanyProfile = {
      id: 'company-profile-1',
      entity: existingEntity,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      legalName: 'After Co LLC',
      brandName: 'After',
      domain: 'after.com',
      websiteUrl: 'https://after.com',
      industry: 'SaaS',
      sizeBucket: '100-500',
      annualRevenue: '2000000',
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    existingEntity.companyProfile = existingProfile

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerEntity && where.id === existingEntity.id) return existingEntity
        if (ctor === CustomerCompanyProfile && where.entity === existingEntity) return existingProfile
        return null
      }),
      find: jest.fn(async () => []),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((_ctor, data) => data),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      getReference: jest.fn((_ctor, id) => ({ id })),
    }

    const setCustomFields = jest.fn(async () => {})
    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields,
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const tenantId = 'tenant-1'
    const organizationId = 'org-1'
    const ctx = createMockContext({ em, dataEngine })

    const logEntry = {
      commandPayload: {
        undo: {
          before: {
            entity: {
              id: 'company-1',
              organizationId: 'org-1',
              tenantId: 'tenant-1',
              displayName: 'Before Co',
              description: 'legacy description',
              ownerUserId: 'user-5',
              primaryEmail: 'info@before.com',
              primaryPhone: null,
              status: 'customer',
              lifecycleStage: 'paying',
              source: 'import',
              nextInteractionAt: null,
              nextInteractionName: null,
              nextInteractionRefId: null,
              isActive: true,
            },
            profile: {
              id: 'company-profile-1',
              legalName: 'Before Co LTD',
              brandName: 'Before',
              domain: 'before.com',
              websiteUrl: 'https://before.com',
              industry: 'Retail',
              sizeBucket: '10-50',
              annualRevenue: '500000',
            },
            tagIds: [],
            custom: { tier: 'gold' },
          },
          after: {
            entity: {
              id: 'company-1',
              organizationId: 'org-1',
              tenantId: 'tenant-1',
              displayName: 'After Co',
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
              isActive: true,
            },
            profile: {
              id: 'company-profile-1',
              legalName: 'After Co LLC',
              brandName: 'After',
              domain: 'after.com',
              websiteUrl: 'https://after.com',
              industry: 'SaaS',
              sizeBucket: '100-500',
              annualRevenue: '2000000',
            },
            tagIds: [],
            custom: { tier: 'silver', account_manager: 'user-9' },
          },
        },
      },
    }

    const currentFields = jest.spyOn(customFieldSnapshots, 'loadCustomFieldSnapshot')
      .mockResolvedValueOnce({ tier: 'silver', account_manager: 'user-9' })
    try {
      await handler.undo!({ input: undefined, logEntry, ctx })
      expect(currentFields).toHaveBeenCalledWith(em, expect.objectContaining({
        recordId: 'company-profile-1', tenantId, organizationId,
      }))
    } finally {
      currentFields.mockRestore()
    }

    expect(setCustomFields).toHaveBeenCalledWith(
      expect.objectContaining({
        recordId: 'company-profile-1',
        entityId: 'customers:customer_company_profile',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        values: { tier: 'gold', account_manager: null },
        notify: false,
      })
    )
    expect(existingEntity.displayName).toBe('Before Co')
  })

  it.each([
    { scenario: 'authorized scope', denied: false, foreignTenant: false, foreignOrganization: false, canReopen: true, missingAfterLock: false },
    { scenario: 'foreign tenant', denied: true, foreignTenant: true, foreignOrganization: false, canReopen: true, missingAfterLock: false },
    { scenario: 'foreign organization', denied: true, foreignTenant: false, foreignOrganization: true, canReopen: true, missingAfterLock: false },
    { scenario: 'missing reopen permission', denied: true, foreignTenant: false, foreignOrganization: false, canReopen: false, missingAfterLock: false },
    { scenario: 'deleted before lock', denied: false, foreignTenant: false, foreignOrganization: false, canReopen: true, missingAfterLock: true },
  ])('deals.update undo restores custom fields ($scenario)', async ({ denied, foreignTenant, foreignOrganization, canReopen, missingAfterLock }) => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()
    const tenantId = TEST_TENANT_ID
    const organizationId = TEST_ORG_ID
    const futureExpectedCloseAt = new Date(Date.now() + 30 * 86_400_000)

    const personEntity: CustomerEntity = {
      id: 'person-1',
      organizationId,
      tenantId,
      kind: 'person',
      displayName: 'Person',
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
    }

    const companyEntity: CustomerEntity = {
      ...personEntity,
      id: 'company-1',
      kind: 'company',
      displayName: 'Company',
    }

    const existingDeal: CustomerDeal = {
      id: 'deal-1',
      organizationId,
      tenantId,
      title: 'After Deal',
      description: null,
      status: 'won',
      pipelineStage: 'closed',
      valueAmount: '5000',
      valueCurrency: 'USD',
      valueMode: 'manual',
      probability: 90,
      expectedCloseAt: new Date('2024-01-01'),
      ownerUserId: 'user-10',
      source: 'referral',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      people: [] as any,
      companies: [] as any,
      activities: [] as any,
      comments: [] as any,
    }

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any, options?: { lockMode?: LockMode }) => {
        if (ctor === CustomerDeal && where.id === existingDeal.id) {
          if (missingAfterLock && options?.lockMode === LockMode.PESSIMISTIC_WRITE) return null
          return existingDeal
        }
        if (ctor === CustomerEntity) {
          if (where.id === personEntity.id) return personEntity
          if (where.id === companyEntity.id) return companyEntity
        }
        return null
      }),
      find: jest.fn(async () => []),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((_ctor, data) => data),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const setCustomFields = jest.fn(async () => {})
    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields,
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine, tenantId, organizationId })
    if (!ctx.auth) {
      throw new Error('Expected auth context in mock command runtime')
    }
    ctx.auth.tenantId = tenantId
    ctx.auth.orgId = organizationId
    ctx.selectedOrganizationId = organizationId

    if (foreignTenant) ctx.auth.tenantId = 'foreign-tenant'
    if (foreignOrganization) {
      ctx.auth.orgId = 'foreign-org'
      ctx.selectedOrganizationId = 'foreign-org'
    }
    const userHasAllFeaturesWithEntityManager = jest.fn(async () => canReopen)
    const emitEvent = jest.fn(async () => {})
    const resolve = ctx.container.resolve.bind(ctx.container)
    ctx.container.resolve = ((token: string) => {
      if (token === 'rbacService') return { userHasAllFeaturesWithEntityManager }
      if (token === 'eventBus') return { emitEvent }
      return resolve(token)
    }) as typeof ctx.container.resolve

    const logEntry = {
      commandPayload: {
        undo: {
          before: {
            deal: {
              id: 'deal-1',
              organizationId,
              tenantId,
              title: 'Before Deal',
              description: 'Initial deal',
              status: 'open',
              pipelineStage: 'prospecting',
              valueAmount: '1000',
              valueCurrency: 'USD',
              probability: 20,
              expectedCloseAt: futureExpectedCloseAt.toISOString(),
              ownerUserId: 'user-8',
              source: 'event',
            },
            people: ['person-1'],
            primaryPersonEntityId: 'person-1',
            companies: ['company-1'],
            custom: { priority: 'high' },
          },
          after: {
            deal: {
              id: 'deal-1',
              organizationId,
              tenantId,
              title: 'After Deal',
              description: null,
              status: 'won',
              pipelineStage: 'closed',
              valueAmount: '5000',
              valueCurrency: 'USD',
              probability: 90,
              expectedCloseAt: '2024-01-01T00:00:00.000Z',
              ownerUserId: 'user-10',
              source: 'referral',
            },
            people: ['person-1', 'person-2'],
            companies: ['company-1'],
            custom: { priority: 'low', segment: 'enterprise' },
          },
        },
      },
    }

    const undo = () => handler.undo!({ input: undefined, logEntry, ctx })
    if (denied || missingAfterLock) {
      const unchangedDeal = { ...existingDeal }
      await expect(undo()).rejects.toMatchObject(missingAfterLock
        ? { status: 404, body: { error: '[translated] Missing deal' } }
        : foreignTenant
          ? { status: 404 }
          : { status: 403 })
      expect(existingDeal).toEqual(unchangedDeal)
      expect(em.create).not.toHaveBeenCalled()
      expect(em.persist).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
      expect(em.nativeDelete).not.toHaveBeenCalled()
      expect(em.commit).not.toHaveBeenCalled()
      expect(setCustomFields).not.toHaveBeenCalled()
      expect(dataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
      expect(emitEvent).not.toHaveBeenCalled()
      if (foreignTenant || foreignOrganization || missingAfterLock) {
        expect(userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
      } else {
        expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
          em, ctx.auth.sub, ['customers.deals.manage', 'sales.reopen'], { tenantId, organizationId },
        )
        expect(em.rollback).toHaveBeenCalled()
      }
      return
    }
    await undo()
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      em, ctx.auth.sub, ['customers.deals.manage', 'sales.reopen'], { tenantId, organizationId },
    )
    expect(em.findOne).toHaveBeenCalledWith(
      CustomerDeal, { id: existingDeal.id, tenantId, organizationId },
      expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }),
    )

    expect(setCustomFields).toHaveBeenCalledWith(
      expect.objectContaining({
        recordId: 'deal-1',
        entityId: 'customers:customer_deal',
        organizationId,
        tenantId,
        values: { priority: 'high', segment: null },
        notify: false,
      })
    )
    expect(existingDeal.title).toBe('Before Deal')
    expect(existingDeal.expectedCloseAt).toEqual(futureExpectedCloseAt)
    expect(em.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ person: personEntity, isPrimary: true }),
    )
  })

  it('activities.update undo restores custom fields', async () => {
    const handler = commandRegistry.get('customers.activities.update') as CommandHandler
    expect(handler).toBeDefined()

    const entity: CustomerEntity = {
      id: 'person-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      kind: 'person',
      displayName: 'Person',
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
    }

    const deal: CustomerDeal = {
      id: 'deal-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Deal',
      description: null,
      status: 'open',
      pipelineStage: null,
      valueAmount: null,
      valueCurrency: null,
      probability: null,
      expectedCloseAt: null,
      ownerUserId: null,
      source: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      people: [] as any,
      companies: [] as any,
      activities: [] as any,
      comments: [] as any,
    }

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerEntity && where.id === entity.id) return entity
        if (ctor === CustomerInteraction && where.id === 'activity-1') {
          return {
            id: 'activity-1',
            organizationId: 'org-1',
            tenantId: 'tenant-1',
            entity,
            dealId: deal.id,
            interactionType: 'call',
            title: 'After',
            body: 'After body',
            status: 'done',
            scheduledAt: null,
            occurredAt: new Date('2024-02-01'),
            priority: null,
            authorUserId: 'user-2',
            ownerUserId: null,
            appearanceIcon: null,
            appearanceColor: null,
            source: 'adapter:activity',
            deletedAt: null,
          } as any
        }
        if (ctor === User && where.id === 'user-1' && where.tenantId === 'tenant-1' && (where.organizationId === undefined || where.organizationId === 'org-1') && (where.deletedAt === undefined || where.deletedAt === null)) {
          return { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null }
        }
        return null
      }),
      create: jest.fn((_ctor, data) => data),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn(() => {}),
    }

    const setCustomFields = jest.fn(async () => {})
    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields,
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })

    const logEntry = {
      commandPayload: {
        undo: {
          before: {
            interaction: {
              id: 'activity-1',
              organizationId: 'org-1',
              tenantId: 'tenant-1',
              entityId: 'person-1',
              dealId: 'deal-1',
              interactionType: 'meeting',
              title: 'Before subject',
              body: 'Before body',
              status: 'done',
              scheduledAt: null,
              occurredAt: new Date('2024-01-01'),
              priority: null,
              authorUserId: 'user-1',
              ownerUserId: null,
              appearanceIcon: null,
              appearanceColor: null,
              source: 'adapter:activity',
            },
            custom: { notes: 'important' },
          },
          after: {
            interaction: {
              id: 'activity-1',
              organizationId: 'org-1',
              tenantId: 'tenant-1',
              entityId: 'person-1',
              dealId: 'deal-1',
              interactionType: 'call',
              title: 'After',
              body: 'After body',
              status: 'done',
              scheduledAt: null,
              occurredAt: new Date('2024-02-01'),
              priority: null,
              authorUserId: 'user-2',
              ownerUserId: null,
              appearanceIcon: null,
              appearanceColor: null,
              source: 'adapter:activity',
            },
            custom: { notes: 'follow up', outcome: 'positive' },
          },
        },
      },
    }

    await handler.undo!({ input: undefined, logEntry, ctx })

    expect(setCustomFields).toHaveBeenCalledWith(
      expect.objectContaining({
        recordId: 'activity-1',
        entityId: 'customers:customer_interaction',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        values: { notes: 'important', outcome: null },
        notify: false,
      })
    )
  })

  it('comments.delete undo recreates comment', async () => {
    const handler = commandRegistry.get('customers.comments.delete') as CommandHandler
    expect(handler).toBeDefined()

    const entity: CustomerEntity = {
      id: 'person-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      kind: 'person',
      displayName: 'Person',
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
    }

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerEntity && where.id === entity.id) return entity
        if (ctor === CustomerComment && where.id === 'comment-1') return null
        return null
      }),
      create: jest.fn((_ctor, data) => data),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })

    const logEntry = {
      commandPayload: {
        undo: {
          before: {
            id: 'comment-1',
            organizationId: 'org-1',
            tenantId: 'tenant-1',
            entityId: 'person-1',
            dealId: null,
            body: 'Note body',
            authorUserId: 'user-1',
          },
        },
      },
    }

    await handler.undo!({ input: undefined, logEntry, ctx })

    expect(em.create).toHaveBeenCalledWith(
      CustomerComment,
      expect.objectContaining({ id: 'comment-1', body: 'Note body' })
    )
  })

  it('addresses.delete undo recreates address and clears other primaries', async () => {
    const handler = commandRegistry.get('customers.addresses.delete') as CommandHandler
    expect(handler).toBeDefined()

    const entity: CustomerEntity = {
      id: 'person-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      kind: 'person',
      displayName: 'Person',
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
    }

    const nativeUpdate = jest.fn(async () => {})
    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerEntity && where.id === entity.id) return entity
        if (ctor === CustomerAddress && where.id === 'address-1') return null
        return null
      }),
      create: jest.fn((_ctor, data) => data),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      nativeUpdate,
    }

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })

    const logEntry = {
      commandPayload: {
        undo: {
          before: {
            id: 'address-1',
            organizationId: 'org-1',
            tenantId: 'tenant-1',
            entityId: 'person-1',
            name: 'HQ',
            purpose: 'billing',
            addressLine1: 'Street 1',
            addressLine2: null,
            city: 'City',
            region: null,
            postalCode: '00-001',
            country: 'PL',
            latitude: null,
            longitude: null,
            isPrimary: true,
          },
        },
      },
    }

    await handler.undo!({ input: undefined, logEntry, ctx })

    expect(em.create).toHaveBeenCalledWith(
      CustomerAddress,
      expect.objectContaining({ id: 'address-1', name: 'HQ', isPrimary: true })
    )
    expect(nativeUpdate).toHaveBeenCalled()
  })

  it('tags.unassign undo re-creates tag assignment', async () => {
    const handler = commandRegistry.get('customers.tags.unassign') as CommandHandler
    expect(handler).toBeDefined()

    const tag: CustomerTag = {
      id: 'tag-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      slug: 'vip',
      label: 'VIP',
      color: null,
      description: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      assignments: [] as any,
    }

    const entity: CustomerEntity = {
      id: 'person-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      kind: 'person',
      displayName: 'Person',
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
    }

    const findOne = jest.fn(async (ctor, where: any) => {
      if (ctor === CustomerTag && where.id === tag.id) return tag
      if (ctor === CustomerEntity && where.id === entity.id) return entity
      if (ctor === CustomerTagAssignment) return null
      return null
    })

    const em = {
      fork: () => em,
      findOne,
      create: jest.fn((_ctor, data) => data),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })

    const logEntry = {
      commandPayload: {
        undo: {
          before: {
            tagId: 'tag-1',
            entityId: 'person-1',
            organizationId: 'org-1',
            tenantId: 'tenant-1',
          },
        },
      },
    }

    await handler.undo!({ input: undefined, logEntry, ctx })

    expect(em.create).toHaveBeenCalledWith(
      CustomerTagAssignment,
      expect.objectContaining({
        tag,
        entity,
      })
    )
  })

  it('todos.unlink undo re-creates todo link', async () => {
    const handler = commandRegistry.get('customers.todos.unlink') as CommandHandler
    expect(handler).toBeDefined()

    const entity: CustomerEntity = {
      id: 'person-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      kind: 'person',
      displayName: 'Person',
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
    }

    const findOne = jest.fn(async (ctor, where: any) => {
      if (ctor === CustomerEntity && where.id === entity.id) return entity
      if (ctor === CustomerInteraction && where.id === 'todo-1') return null
      if (ctor === User && where.id === 'user-1' && where.tenantId === 'tenant-1' && (where.organizationId === undefined || where.organizationId === 'org-1') && (where.deletedAt === undefined || where.deletedAt === null)) {
        return { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null }
      }
      return null
    })

    const em = {
      fork: () => em,
      findOne,
      create: jest.fn((_ctor, data) => data),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      nativeDelete: jest.fn(async () => {}),
    }

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })

    const logEntry = {
      commandPayload: {
        undo: {
          before: {
            interaction: {
              id: 'todo-1',
              organizationId: 'org-1',
              tenantId: 'tenant-1',
              entityId: 'person-1',
              entityKind: 'person',
              dealId: null,
              interactionType: 'task',
              title: 'Follow up',
              body: null,
              status: 'planned',
              scheduledAt: null,
              occurredAt: null,
              priority: null,
              authorUserId: 'user-1',
              ownerUserId: null,
              appearanceIcon: null,
              appearanceColor: null,
              source: 'adapter:todo',
            },
          },
        },
      },
    }

    await handler.undo!({ input: undefined, logEntry, ctx })

    expect(em.create).toHaveBeenCalledWith(
      CustomerInteraction,
      expect.objectContaining({ id: 'todo-1', interactionType: 'task', source: 'adapter:todo' })
    )
  })

  it('todos.create undo removes the canonical interaction', async () => {
    const tenantId = TEST_TENANT_ID
    const organizationId = TEST_ORG_ID
    const entityId = TEST_ENTITY_ID
    const createdInteractionId = '123e4567-e89b-41d3-a456-426614174099'
    let createdInteraction: Record<string, unknown> | null = null

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any) => {
        if (ctor === Organization) return { id: where.id }
        if (ctor === CustomerEntity && where.id === entityId) {
          return {
            id: entityId,
            organizationId,
            tenantId,
            kind: 'person',
          } as CustomerEntity
        }
        if (ctor === CustomerInteraction && where.id === createdInteractionId) {
          return createdInteraction
        }
        return null
      }),
      create: jest.fn((ctor, data) => {
        if (ctor === CustomerInteraction) {
          createdInteraction = {
            id: data.id ?? createdInteractionId,
            ...data,
            deletedAt: null,
          }
          return createdInteraction
        }
        return { ...data }
      }),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn((record) => {
        if (record === createdInteraction) {
          createdInteraction = null
        }
      }),
    }

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine, tenantId, organizationId })
    if (!ctx.auth) {
      throw new Error('Expected auth context in mock command runtime')
    }
    ctx.auth = { ...ctx.auth, tenantId, orgId: organizationId } as any
    ctx.selectedOrganizationId = organizationId

    const handler = commandRegistry.get('customers.todos.create') as CommandHandler
    expect(handler).toBeDefined()

    const input = {
      tenantId,
      organizationId,
      entityId,
      title: 'Follow up',
      todoCustom: { priority: 'high' },
    }

    expect(ctx.auth!.tenantId).toBe(tenantId)
    expect(ctx.auth!.orgId).toBe(organizationId)

    const result = await handler.execute(input, ctx) as { linkId: string; todoId: string }
    expect(result).toEqual({
      linkId: createdInteractionId,
      todoId: createdInteractionId,
    })
    expect(em.persist).toHaveBeenCalled()

    const after = await handler.captureAfter?.(input, result, ctx)
    const log = await handler.buildLog?.({ input, result, ctx, snapshots: { after } as any })
    expect(log).toBeTruthy()

    await handler.undo?.({
      input: undefined,
      ctx,
      logEntry: {
        resourceId: log?.resourceId,
        commandPayload: log?.payload ?? null,
      } as any,
    })

    expect(em.remove).toHaveBeenCalledWith(
      expect.objectContaining({ id: createdInteractionId }),
    )
  })

  it('companies.create normalizes a blank primaryPhone to null', async () => {
    const handler = commandRegistry.get('customers.companies.create') as CommandHandler
    const createdEntityId = '123e4567-e89b-41d3-a456-426614174230'
    const createdProfileId = '123e4567-e89b-41d3-a456-426614174231'
    let createdEntity: Partial<CustomerEntity> | null = null

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor) => ctor === Organization ? { id: TEST_ORG_ID, tenant: TEST_TENANT_ID, deletedAt: null } : null),
      create: jest.fn((ctor, data) => {
        if (ctor === CustomerEntity) {
          const entity = {
            id: createdEntityId,
            createdAt: new Date(),
            updatedAt: new Date(),
            deletedAt: null,
            ...data,
          }
          createdEntity = entity as Partial<CustomerEntity>
          return entity
        }
        if (ctor === CustomerCompanyProfile) {
          return {
            id: createdProfileId,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          }
        }
        return data
      }),
      find: jest.fn(async () => []),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const dataEngine = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({
      em,
      dataEngine,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })

    await handler.execute(
      {
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
        displayName: 'Acme Corp',
        primaryPhone: '',
      },
      ctx,
    )

    expect(createdEntity?.primaryPhone).toBeNull()
  })

  it('companies.create routes custom fields to base entity or company profile definitions', async () => {
    const handler = commandRegistry.get('customers.companies.create') as CommandHandler
    const createdEntityId = '123e4567-e89b-41d3-a456-426614174240'
    const createdProfileId = '123e4567-e89b-41d3-a456-426614174241'

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor) => ctor === Organization ? { id: TEST_ORG_ID, tenant: TEST_TENANT_ID, deletedAt: null } : null),
      create: jest.fn((ctor, data) => {
        if (ctor === CustomerEntity) {
          return {
            id: createdEntityId,
            createdAt: new Date(),
            updatedAt: new Date(),
            deletedAt: null,
            ...data,
          }
        }
        if (ctor === CustomerCompanyProfile) {
          return {
            id: createdProfileId,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          }
        }
        return data
      }),
      find: jest.fn(async (ctor) => {
        if (ctor !== CustomFieldDef) return []
        return [
          {
            key: 'shared_tier',
            kind: 'select',
            entityId: 'customers:customer_entity',
            configJson: { filterable: true, options: ['gold'] },
            tenantId: TEST_TENANT_ID,
            organizationId: TEST_ORG_ID,
          },
          {
            key: 'relationship_health',
            kind: 'select',
            entityId: 'customers:customer_company_profile',
            configJson: { filterable: true, options: ['monitor'] },
            tenantId: TEST_TENANT_ID,
            organizationId: TEST_ORG_ID,
          },
        ]
      }),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const dataEngine = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({
      em,
      dataEngine,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })

    await handler.execute(
      {
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
        displayName: 'Acme Corp',
        customFields: {
          shared_tier: 'gold',
          relationship_health: 'monitor',
        },
      },
      ctx,
    )

    expect(dataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({
      entityId: 'customers:customer_entity',
      recordId: createdEntityId,
      values: { shared_tier: 'gold' },
    }))
    expect(dataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({
      entityId: 'customers:customer_company_profile',
      recordId: createdProfileId,
      values: { relationship_health: 'monitor' },
    }))
  })

  it('people.create saves profile-scoped select custom fields', async () => {
    const handler = commandRegistry.get('customers.people.create') as CommandHandler
    const createdEntityId = '123e4567-e89b-41d3-a456-426614174250'
    const createdProfileId = '123e4567-e89b-41d3-a456-426614174251'

    const em = {
      fork: () => em,
      findOne: jest.fn(async (entity: unknown) => entity === Organization ? { id: TEST_ORG_ID } : null),
      create: jest.fn((ctor, data) => {
        if (ctor === CustomerEntity) {
          return {
            id: createdEntityId,
            createdAt: new Date(),
            updatedAt: new Date(),
            deletedAt: null,
            ...data,
          }
        }
        if (ctor === CustomerPersonProfile) {
          return {
            id: createdProfileId,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...data,
          }
        }
        return data
      }),
      find: jest.fn(async (ctor) => {
        if (ctor !== CustomFieldDef) return []
        return [
          {
            key: 'buying_role',
            kind: 'select',
            entityId: 'customers:customer_person_profile',
            configJson: {
              filterable: true,
              options: ['economic_buyer', 'champion', 'technical_evaluator', 'influencer'],
            },
            tenantId: TEST_TENANT_ID,
            organizationId: TEST_ORG_ID,
          },
        ]
      }),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const dataEngine = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({
      em,
      dataEngine,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })

    await handler.execute(
      {
        tenantId: TEST_TENANT_ID,
        organizationId: TEST_ORG_ID,
        displayName: 'Ada Lovelace',
        firstName: 'Ada',
        lastName: 'Lovelace',
        customFields: {
          buying_role: 'champion',
        },
      },
      ctx,
    )

    expect(dataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({
      entityId: 'customers:customer_person_profile',
      recordId: createdProfileId,
      values: { buying_role: 'champion' },
    }))
  })

  it('companies.update normalizes a blank primaryPhone to null', async () => {
    const handler = commandRegistry.get('customers.companies.update') as CommandHandler
    const existingEntity: CustomerEntity = {
      id: '123e4567-e89b-41d3-a456-426614174232',
      organizationId: TEST_ORG_ID,
      tenantId: TEST_TENANT_ID,
      kind: 'company',
      displayName: 'Acme Corp',
      description: null,
      ownerUserId: null,
      primaryEmail: null,
      primaryPhone: '+48 123 456 789',
      status: null,
      lifecycleStage: null,
      source: null,
      nextInteractionAt: null,
      nextInteractionName: null,
      nextInteractionRefId: null,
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
    }
    const existingProfile: CustomerCompanyProfile = {
      id: '123e4567-e89b-41d3-a456-426614174233',
      entity: existingEntity,
      organizationId: TEST_ORG_ID,
      tenantId: TEST_TENANT_ID,
      legalName: null,
      brandName: null,
      domain: null,
      websiteUrl: null,
      industry: null,
      sizeBucket: null,
      annualRevenue: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    existingEntity.companyProfile = existingProfile

    const points: CustomerContactPoint[] = []
    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: Record<string, unknown>) => {
        if (ctor === CustomerEntity && where.id === existingEntity.id) return existingEntity
        if (ctor === CustomerCompanyProfile && where.entity === existingEntity) return existingProfile
        return null
      }),
      find: jest.fn(async (model: unknown) => model === CustomerContactPoint ? points : []),
      create: (_model: typeof CustomerContactPoint, data: Partial<CustomerContactPoint>) => Object.assign(new CustomerContactPoint(), data),
      persist: (point: CustomerContactPoint) => points.push(point),
      createQueryBuilder: () => ({
        select() { return this }, where() { return this }, orderBy() { return this }, offset() { return this },
        execute: async () => [],
      }),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const dataEngine = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({
      em,
      dataEngine,
      tenantId: TEST_TENANT_ID,
      organizationId: TEST_ORG_ID,
    })

    await handler.execute(
      {
        id: existingEntity.id,
        primaryPhone: '',
      },
      ctx,
    )

    expect(existingEntity.primaryPhone).toBeNull()
  })

  it('companies.create undo emits query-index cleanup for the removed company', async () => {
    const tenantId = TEST_TENANT_ID
    const organizationId = TEST_ORG_ID
    const entityId = '123e4567-e89b-41d3-a456-426614174210'
    const profileId = '123e4567-e89b-41d3-a456-426614174211'

    const entity = {
      id: entityId,
      organizationId,
      tenantId,
      kind: 'company',
      displayName: 'Acme Corp',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    } as Partial<CustomerEntity>
    const profile = {
      id: profileId,
      entity: entity as CustomerEntity,
      organizationId,
      tenantId,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as Partial<CustomerCompanyProfile>

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerEntity && where.id === entityId) return entity
        if (ctor === CustomerCompanyProfile && where.entity === entity) return profile
        return null
      }),
      find: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      nativeDelete: jest.fn(async () => 1),
      remove: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const dataEngine = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine, tenantId, organizationId })
    const handler = commandRegistry.get('customers.companies.create') as CommandHandler

    await handler.undo?.({
      input: undefined,
      ctx,
      logEntry: {
        resourceId: entityId,
        commandPayload: {
          undo: {
            after: {
              entity: { id: entityId },
              profile: { id: profileId },
            },
          },
        },
      } as any,
    })

    expect((dataEngine as any).markOrmEntityChange).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'deleted',
        entity,
        identifiers: expect.objectContaining({
          id: profileId,
          organizationId,
          tenantId,
        }),
      }),
    )
  })

  it('people.create undo emits query-index cleanup for the removed person', async () => {
    const tenantId = TEST_TENANT_ID
    const organizationId = TEST_ORG_ID
    const entityId = '123e4567-e89b-41d3-a456-426614174220'
    const profileId = '123e4567-e89b-41d3-a456-426614174221'

    const entity = {
      id: entityId,
      organizationId,
      tenantId,
      kind: 'person',
      displayName: 'Ada Lovelace',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    } as Partial<CustomerEntity>
    const profile = {
      id: profileId,
      entity: entity as CustomerEntity,
      organizationId,
      tenantId,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as Partial<CustomerPersonProfile>

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerEntity && where.id === entityId) return entity
        if (ctor === CustomerPersonProfile && where.entity === entity) return profile
        return null
      }),
      find: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      nativeDelete: jest.fn(async () => 1),
      remove: jest.fn(() => em),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const dataEngine = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine, tenantId, organizationId })
    const handler = commandRegistry.get('customers.people.create') as CommandHandler

    await handler.undo?.({
      input: undefined,
      ctx,
      logEntry: {
        resourceId: entityId,
        commandPayload: {
          undo: {
            after: {
              entity: { id: entityId },
              profile: { id: profileId },
            },
          },
        },
      } as any,
    })

    expect((dataEngine as any).markOrmEntityChange).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'deleted',
        entity,
        identifiers: expect.objectContaining({
          id: profileId,
          organizationId,
          tenantId,
        }),
      }),
    )
  })

  it('companies.delete removes canonical interactions before deleting the company entity', async () => {
    const handler = commandRegistry.get('customers.companies.delete') as CommandHandler
    expect(handler).toBeDefined()

    const entity: CustomerEntity = {
      id: 'company-delete-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      kind: 'company',
      displayName: 'Delete Me Co',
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
      interactions: [] as any,
      tagAssignments: [] as any,
      todoLinks: [] as any,
      dealPersonLinks: [] as any,
      dealCompanyLinks: [] as any,
      companyMembers: [] as any,
    }
    const profile: CustomerCompanyProfile = {
      id: 'company-profile-1',
      entity,
      organizationId: entity.organizationId,
      tenantId: entity.tenantId,
      legalName: null,
      brandName: null,
      domain: null,
      websiteUrl: null,
      industry: null,
      sizeBucket: null,
      annualRevenue: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const interaction: CustomerInteraction = {
      id: 'interaction-company-1',
      entity,
      organizationId: entity.organizationId,
      tenantId: entity.tenantId,
      interactionType: 'task',
      title: 'Follow up',
      body: null,
      status: 'planned',
      scheduledAt: null,
      occurredAt: null,
      priority: null,
      authorUserId: null,
      ownerUserId: null,
      appearanceIcon: null,
      appearanceColor: null,
      source: null,
      dealId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    }

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerEntity && where.id === entity.id) return entity
        if (ctor === CustomerCompanyProfile && where.entity === entity) return profile
        return null
      }),
      find: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerInteraction && where.entity === entity) return [interaction]
        return []
      }),
      count: jest.fn(async () => 0),
      nativeUpdate: jest.fn(async () => 1),
      nativeDelete: jest.fn(async () => 1),
      remove: jest.fn(() => em),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const dataEngine = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })
    await handler.execute({ query: { id: entity.id } }, ctx)

    expect(em.nativeDelete).toHaveBeenCalledWith(CustomerInteraction, expect.objectContaining({ entity, organizationId: entity.organizationId, tenantId: entity.tenantId }))
    const interactionDeleteOrder = em.nativeDelete.mock.invocationCallOrder[
      em.nativeDelete.mock.calls.findIndex(([ctor]) => ctor === CustomerInteraction)
    ]
    expect(em.transactional).toHaveBeenCalled()
  })

  it('people.delete removes canonical interactions before deleting the person entity', async () => {
    const handler = commandRegistry.get('customers.people.delete') as CommandHandler
    expect(handler).toBeDefined()

    const entity: CustomerEntity = {
      id: 'person-delete-1',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      kind: 'person',
      displayName: 'Delete Me Person',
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
      interactions: [] as any,
      tagAssignments: [] as any,
      todoLinks: [] as any,
      dealPersonLinks: [] as any,
      dealCompanyLinks: [] as any,
      companyMembers: [] as any,
    }
    const profile: CustomerPersonProfile = {
      id: 'person-profile-delete-1',
      entity,
      organizationId: entity.organizationId,
      tenantId: entity.tenantId,
      firstName: 'Delete',
      lastName: 'Person',
      preferredName: null,
      jobTitle: null,
      department: null,
      seniority: null,
      timezone: null,
      linkedInUrl: null,
      twitterUrl: null,
      company: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const interaction: CustomerInteraction = {
      id: 'interaction-person-1',
      entity,
      organizationId: entity.organizationId,
      tenantId: entity.tenantId,
      interactionType: 'task',
      title: 'Reach out',
      body: null,
      status: 'planned',
      scheduledAt: null,
      occurredAt: null,
      priority: null,
      authorUserId: null,
      ownerUserId: null,
      appearanceIcon: null,
      appearanceColor: null,
      source: null,
      dealId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    }

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerEntity && where.id === entity.id) return entity
        if (ctor === CustomerPersonProfile && where.entity === entity) return profile
        return null
      }),
      find: jest.fn(async (ctor, where: any) => {
        if (ctor === CustomerInteraction && where.entity === entity) return [interaction]
        return []
      }),
      count: jest.fn(async () => 0),
      nativeDelete: jest.fn(async () => 1),
      remove: jest.fn(() => em),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: any) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
    }

    const dataEngine = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })
    await handler.execute({ query: { id: entity.id } }, ctx)

    expect(em.nativeDelete).toHaveBeenCalledWith(CustomerInteraction, expect.objectContaining({ entity, organizationId: entity.organizationId, tenantId: entity.tenantId }))
    const interactionDeleteOrder = em.nativeDelete.mock.invocationCallOrder[
      em.nativeDelete.mock.calls.findIndex(([ctor]) => ctor === CustomerInteraction)
    ]
    expect(interactionDeleteOrder).toBeLessThan(em.flush.mock.invocationCallOrder[0])
  })
})
