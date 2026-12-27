jest.mock('../../lib/customerReferenceLocks', () => ({
  ...jest.requireActual('../../lib/customerReferenceLocks'),
  lockCustomerReferences: jest.fn(async () => undefined),
  lockCustomerReferenceRecord: jest.fn(async () => undefined),
  lockPersonCompanyReferences: jest.fn(async () => undefined),
  lockDealCustomerReferences: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (emInstance: any, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.find(entity, filters, opts),
  findOneWithDecryption: (emInstance: any, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.findOne(entity, filters, opts),
}))

import '@open-mercato/core/modules/customers/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import {
  CustomerDeal,
  CustomerDealStageTransition,
  CustomerDictionaryEntry,
  CustomerPipeline,
  CustomerPipelineStage,
} from '../../data/entities'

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
      if (token === 'moduleConfigService') {
        return {
          getRecord: async () => ({
            source: 'tenant',
            tenantId: 'tenant-1',
            value: { won: ['win', 'won'], lost: ['lost', 'loose'], closed: ['closed', 'archived'] },
          }),
        }
      }
      switch (token) {
        case 'em':
          return em
        case 'dataEngine':
          return engine
        case 'rbacService':
          return { userHasAllFeaturesWithEntityManager: jest.fn(async () => true) }
        case 'eventBus':
          return undefined
        default:
          throw new Error(`Unexpected dependency: ${token}`)
      }
    },
  }

  return {
    container: container as any,
    auth: {
      sub: '550e8400-e29b-41d4-a716-446655440099',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    } as any,
    selectedOrganizationId: 'org-1',
    organizationScope: null,
    organizationIds: null,
    request: undefined as any,
  }
}

describe('customers.deals.update stage transitions', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('prepares successfully when the stage transition table is missing', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()

    const existingDeal: CustomerDeal = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Expansion renewal',
      description: null,
      status: 'open',
      pipelineStage: 'Discovery',
      pipelineId: '550e8400-e29b-41d4-a716-446655440010',
      pipelineStageId: '550e8400-e29b-41d4-a716-446655440011',
      valueAmount: '12000',
      valueCurrency: 'USD',
      probability: 65,
      expectedCloseAt: null,
      ownerUserId: null,
      source: 'Referral',
      closureOutcome: null,
      lossReasonId: null,
      lossNotes: null,
      createdAt: new Date('2026-04-10T08:00:00.000Z'),
      updatedAt: new Date('2026-04-10T08:00:00.000Z'),
      deletedAt: null,
      people: [] as any,
      companies: [] as any,
      activities: [] as any,
      comments: [] as any,
      stageTransitions: [] as any,
    }

    const em: any = {
      getKysely: jest.fn(() => createKyselyStub()),
      findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
        if (ctor === CustomerDeal && where.id === existingDeal.id) return existingDeal
        return null
      }),
      find: jest.fn(async (ctor: unknown) => {
        if (ctor === CustomerDealStageTransition) {
          const error = new Error('relation "customer_deal_stage_transitions" does not exist') as Error & { code?: string }
          error.code = '42P01'
          throw error
        }
        return []
      }),
    }
    em.fork = jest.fn(() => em)

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const prepared = await handler.prepare!(
      { id: '550e8400-e29b-41d4-a716-446655440000' },
      ctx,
    )

    expect(prepared).toEqual({
      before: expect.objectContaining({
        deal: expect.objectContaining({ id: existingDeal.id }),
        transitions: [],
      }),
    })

    warnSpy.mockRestore()
  })

  it('persists a stage transition when the pipeline stage changes', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()

    const existingDeal: CustomerDeal = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Expansion renewal',
      description: null,
      status: 'open',
      pipelineStage: 'Discovery',
      pipelineId: '550e8400-e29b-41d4-a716-446655440010',
      pipelineStageId: '550e8400-e29b-41d4-a716-446655440011',
      valueAmount: '12000',
      valueCurrency: 'USD',
      probability: 65,
      expectedCloseAt: null,
      ownerUserId: null,
      source: 'Referral',
      closureOutcome: null,
      lossReasonId: null,
      lossNotes: null,
      createdAt: new Date('2026-04-10T08:00:00.000Z'),
      updatedAt: new Date('2026-04-10T08:00:00.000Z'),
      deletedAt: null,
      people: [] as any,
      companies: [] as any,
      activities: [] as any,
      comments: [] as any,
      stageTransitions: [] as any,
    }

    const stageTwo: CustomerPipelineStage = {
      id: '550e8400-e29b-41d4-a716-446655440012',
      pipelineId: '550e8400-e29b-41d4-a716-446655440010',
      label: 'Proposal',
      order: 2,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      isDefault: false,
      winProbability: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as CustomerPipelineStage

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
        if (ctor === CustomerDeal && where.id === existingDeal.id) return existingDeal
        if (ctor === CustomerPipeline && where.id === existingDeal.pipelineId) return { id: existingDeal.pipelineId, tenantId: existingDeal.tenantId, organizationId: existingDeal.organizationId }
        if (ctor === CustomerPipelineStage && where.id === stageTwo.id) return stageTwo
        if (ctor === CustomerDealStageTransition) return null
        if (ctor === CustomerDictionaryEntry) return null
        return null
      }),
      find: jest.fn(async () => []),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      upsert: jest.fn(async (ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: (inner: typeof em) => Promise<unknown>) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      getReference: jest.fn(),
      remove: jest.fn(),
    }

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })

    const result = await handler.execute!(
      {
        id: '550e8400-e29b-41d4-a716-446655440000',
        pipelineStageId: '550e8400-e29b-41d4-a716-446655440012',
      },
      ctx,
    )

    expect(result).toEqual({ dealId: '550e8400-e29b-41d4-a716-446655440000' })
    expect(existingDeal.pipelineStageId).toBe('550e8400-e29b-41d4-a716-446655440012')
    expect(existingDeal.pipelineStage).toBe('Proposal')
    expect(em.persist).toHaveBeenCalledWith(
      expect.objectContaining({
        stageId: '550e8400-e29b-41d4-a716-446655440012',
        stageLabel: 'Proposal',
        stageOrder: 2,
        transitionedByUserId: '550e8400-e29b-41d4-a716-446655440099',
      }),
    )
  })

  it.each([
    {
      closureOutcome: 'won' as const,
      status: 'win',
      terminalStageId: '550e8400-e29b-41d4-a716-446655440012',
      terminalStageLabel: 'Win',
      lossReasonId: undefined,
    },
    {
      closureOutcome: 'lost' as const,
      status: 'lost',
      terminalStageId: '550e8400-e29b-41d4-a716-446655440013',
      terminalStageLabel: 'Lost',
      lossReasonId: '550e8400-e29b-41d4-a716-446655440021',
    },
  ])(
    'moves a $closureOutcome deal to the matching terminal stage',
    async ({ closureOutcome, status, terminalStageId, terminalStageLabel, lossReasonId }) => {
      const handler = commandRegistry.get('customers.deals.update') as CommandHandler
      expect(handler).toBeDefined()

      const existingDeal: CustomerDeal = {
        id: '550e8400-e29b-41d4-a716-446655440000',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        title: 'Expansion renewal',
        description: null,
        status: 'open',
        pipelineStage: 'Discovery',
        pipelineId: '550e8400-e29b-41d4-a716-446655440010',
        pipelineStageId: '550e8400-e29b-41d4-a716-446655440011',
        valueAmount: '12000',
        valueCurrency: 'USD',
        probability: 65,
        expectedCloseAt: null,
        ownerUserId: null,
        source: 'Referral',
        closureOutcome: null,
        lossReasonId: null,
        lossNotes: null,
        createdAt: new Date('2026-04-10T08:00:00.000Z'),
        updatedAt: new Date('2026-04-10T08:00:00.000Z'),
        deletedAt: null,
        people: [] as any,
        companies: [] as any,
        activities: [] as any,
        comments: [] as any,
        stageTransitions: [] as any,
      }

      const terminalStage: CustomerPipelineStage = {
        id: terminalStageId,
        pipelineId: '550e8400-e29b-41d4-a716-446655440010',
        label: terminalStageLabel,
        order: 7,
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as CustomerPipelineStage

      const em = {
        fork: () => em,
        findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
          if (ctor === CustomerDeal && where.id === existingDeal.id) return existingDeal
          if (ctor === CustomerPipeline && where.id === existingDeal.pipelineId) return { id: existingDeal.pipelineId, tenantId: existingDeal.tenantId, organizationId: existingDeal.organizationId }
          if (ctor === CustomerDealStageTransition) return null
          if (ctor === CustomerDictionaryEntry) return null
          return null
        }),
        find: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
          if (ctor === CustomerPipelineStage && where.pipelineId === existingDeal.pipelineId) {
            return [terminalStage]
          }
          return []
        }),
        nativeDelete: jest.fn(async () => {}),
        create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      upsert: jest.fn(async (ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
        persist: jest.fn(() => {}),
        flush: jest.fn(async () => {}),
        transactional: jest.fn(async (fn: (inner: typeof em) => Promise<unknown>) => fn(em)),
        begin: jest.fn().mockResolvedValue(undefined),
        commit: jest.fn().mockResolvedValue(undefined),
        rollback: jest.fn().mockResolvedValue(undefined),
        getReference: jest.fn(),
        remove: jest.fn(),
      }

      const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
        setCustomFields: jest.fn(async () => {}),
        emitOrmEntityEvent: jest.fn(async () => {}),
      }

      const ctx = createMockContext({ em, dataEngine })

      await handler.execute!(
        {
          id: existingDeal.id,
          closureOutcome,
          status,
          ...(lossReasonId ? { lossReasonId } : {}),
        },
        ctx,
      )

      expect(existingDeal.status).toBe(status === 'won' ? 'win' : status === 'loose' ? 'lost' : status)
      expect(existingDeal.closureOutcome).toBe(closureOutcome)
      expect(existingDeal.pipelineStageId).toBe(terminalStageId)
      expect(existingDeal.pipelineStage).toBe(terminalStageLabel.toLowerCase())
      expect(existingDeal.lossReasonId).toBe(lossReasonId ?? null)
      expect(em.persist).toHaveBeenCalledWith(
        expect.objectContaining({
          stageId: terminalStageId,
          stageLabel: terminalStageLabel,
          stageOrder: 7,
        }),
      )
    },
  )

  it.each([
    {
      status: 'won',
      closureOutcome: 'won' as const,
      terminalStageId: '550e8400-e29b-41d4-a716-446655440012',
      terminalStageLabel: 'Win',
    },
    {
      status: 'lost',
      closureOutcome: 'lost' as const,
      terminalStageId: '550e8400-e29b-41d4-a716-446655440013',
      terminalStageLabel: 'Lost',
    },
    {
      status: 'win',
      closureOutcome: 'won' as const,
      terminalStageId: '550e8400-e29b-41d4-a716-446655440012',
      terminalStageLabel: 'Win',
    },
    {
      status: 'loose',
      closureOutcome: 'lost' as const,
      terminalStageId: '550e8400-e29b-41d4-a716-446655440013',
      terminalStageLabel: 'Lost',
    },
  ])(
    'derives the closure outcome from the $status spelling and moves the deal to the terminal stage',
    async ({ status, closureOutcome, terminalStageId, terminalStageLabel }) => {
      const handler = commandRegistry.get('customers.deals.update') as CommandHandler
      expect(handler).toBeDefined()

      const existingDeal: CustomerDeal = {
        id: '550e8400-e29b-41d4-a716-446655440000',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        title: 'Expansion renewal',
        description: null,
        status: 'open',
        pipelineStage: 'Discovery',
        pipelineId: '550e8400-e29b-41d4-a716-446655440010',
        pipelineStageId: '550e8400-e29b-41d4-a716-446655440011',
        valueAmount: '12000',
        valueCurrency: 'USD',
        probability: 65,
        expectedCloseAt: null,
        ownerUserId: null,
        source: 'Referral',
        closureOutcome: null,
        lossReasonId: null,
        lossNotes: null,
        createdAt: new Date('2026-04-10T08:00:00.000Z'),
        updatedAt: new Date('2026-04-10T08:00:00.000Z'),
        deletedAt: null,
        people: [] as any,
        companies: [] as any,
        activities: [] as any,
        comments: [] as any,
        stageTransitions: [] as any,
      }

      const terminalStage: CustomerPipelineStage = {
        id: terminalStageId,
        pipelineId: '550e8400-e29b-41d4-a716-446655440010',
        label: terminalStageLabel,
        order: 7,
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as CustomerPipelineStage

      const em = {
        fork: () => em,
        findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
          if (ctor === CustomerDeal && where.id === existingDeal.id) return existingDeal
          if (ctor === CustomerPipeline && where.id === existingDeal.pipelineId) return { id: existingDeal.pipelineId, tenantId: existingDeal.tenantId, organizationId: existingDeal.organizationId }
          if (ctor === CustomerDealStageTransition) return null
          if (ctor === CustomerDictionaryEntry) return null
          return null
        }),
        find: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
          if (ctor === CustomerPipelineStage && where.pipelineId === existingDeal.pipelineId) {
            return [terminalStage]
          }
          return []
        }),
        nativeDelete: jest.fn(async () => {}),
        create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      upsert: jest.fn(async (ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
        persist: jest.fn(() => {}),
        flush: jest.fn(async () => {}),
        transactional: jest.fn(async (fn: (inner: typeof em) => Promise<unknown>) => fn(em)),
        begin: jest.fn().mockResolvedValue(undefined),
        commit: jest.fn().mockResolvedValue(undefined),
        rollback: jest.fn().mockResolvedValue(undefined),
        getReference: jest.fn(),
        remove: jest.fn(),
      }

      const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
        setCustomFields: jest.fn(async () => {}),
        emitOrmEntityEvent: jest.fn(async () => {}),
      }

      const ctx = createMockContext({ em, dataEngine })

      await handler.execute!(
        {
          id: existingDeal.id,
          status,
        },
        ctx,
      )

      expect(existingDeal.status).toBe(status === 'won' ? 'win' : status === 'loose' ? 'lost' : status)
      expect(existingDeal.closureOutcome).toBe(closureOutcome)
      expect(existingDeal.pipelineStageId).toBe(terminalStageId)
      expect(existingDeal.pipelineStage).toBe(terminalStageLabel.toLowerCase())
      expect(em.persist).toHaveBeenCalledWith(
        expect.objectContaining({
          stageId: terminalStageId,
          stageLabel: terminalStageLabel,
          stageOrder: 7,
        }),
      )
    },
  )

  it.each([
    ['win', 'won', true, { status: 'open' }, true],
    ['lost', 'lost', true, { status: 'open' }, true],
    ['win', 'won', false, { status: 'open' }, true],
    ['lost', 'lost', false, { status: 'open' }, true],
    ['closed', null, false, { status: 'open' }, true],
    ['archived', null, false, { status: 'open' }, true],
    ['Won', null, false, { status: 'negotiation' }, true],
    ['open', 'lost', false, { closureOutcome: null }, true],
    ['open', 'lost', true, { closureOutcome: null }, true],
    ['lost', 'lost', false, { title: 'Edited title' }, false],
    ['lost', 'lost', false, { pipelineId: null, pipelineStageId: null }, false],
    ['lost', 'lost', false, { pipelineStage: 'Discovery' }, false],
    ['lost', 'lost', false, { status: 'closed' }, false],
    ['open', null, false, { status: 'negotiation' }, false],
  ] as const)('checks reopen permission for %s / %s (allowed: %s)', async (status, closureOutcome, allowed, update, reopens) => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()

    const existingDeal: CustomerDeal = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Expansion renewal',
      description: null,
      status,
      pipelineStage: 'Win',
      pipelineId: '550e8400-e29b-41d4-a716-446655440010',
      pipelineStageId: '550e8400-e29b-41d4-a716-446655440012',
      valueAmount: '12000',
      valueCurrency: 'USD',
      probability: 100,
      expectedCloseAt: null,
      ownerUserId: null,
      source: 'Referral',
      closureOutcome,
      lossReasonId: '550e8400-e29b-41d4-a716-446655440021',
      lossNotes: 'Pricing objection',
      createdAt: new Date('2026-04-10T08:00:00.000Z'),
      updatedAt: new Date('2026-04-10T08:00:00.000Z'),
      deletedAt: null,
      people: [] as any,
      companies: [] as any,
      activities: [] as any,
      comments: [] as any,
      stageTransitions: [] as any,
    }

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
        if (ctor === CustomerDeal && where.id === existingDeal.id) return existingDeal
        if (ctor === CustomerPipelineStage) return null
        if (ctor === CustomerDealStageTransition) return null
        if (ctor === CustomerDictionaryEntry) return null
        return null
      }),
      find: jest.fn(async () => []),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      upsert: jest.fn(async (ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: (inner: typeof em) => Promise<unknown>) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      getReference: jest.fn(),
      remove: jest.fn(),
    }

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })

    const userHasAllFeaturesWithEntityManager = jest.fn(async () => allowed)
    const resolve = ctx.container.resolve.bind(ctx.container)
    ctx.container.resolve = ((token: string) => token === 'rbacService'
      ? { userHasAllFeaturesWithEntityManager }
      : resolve(token)) as typeof ctx.container.resolve
    const execute = () => handler.execute!({ id: existingDeal.id, ...update }, ctx)
    if (reopens && !allowed) {
      await expect(execute()).rejects.toMatchObject({ status: 403 })
      expect(existingDeal.status).toBe(status)
      expect(existingDeal.closureOutcome).toBe(closureOutcome)
      expect(existingDeal.lossNotes).toBe('Pricing objection')
      expect(em.flush).not.toHaveBeenCalled()
      expect(dataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
    } else {
      await execute()
    }
    if (!reopens) {
      expect(userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
      expect(existingDeal.status).toBe('status' in update ? update.status : status)
      expect(existingDeal.closureOutcome).toBe(closureOutcome)
      expect(existingDeal.lossNotes).toBe('Pricing objection')
      return
    }
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      em, ctx.auth!.sub, ['customers.deals.manage', 'sales.reopen'],
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(em.findOne).toHaveBeenCalledWith(CustomerDeal, expect.objectContaining({
      id: existingDeal.id, tenantId: 'tenant-1', organizationId: 'org-1',
    }), expect.objectContaining({ refresh: true, lockMode: expect.anything() }))
    if (!allowed) return

    expect(existingDeal.status).toBe('open')
    expect(existingDeal.closureOutcome).toBeNull()
    if ('status' in update) {
      expect(existingDeal.lossReasonId).toBeNull()
      expect(existingDeal.lossNotes).toBeNull()
    }
  })

  it('keeps closure state when a closed deal is saved with the seeded closed status', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()

    const existingDeal: CustomerDeal = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Expansion renewal',
      description: null,
      status: 'loose',
      pipelineStage: 'Lost',
      pipelineId: '550e8400-e29b-41d4-a716-446655440010',
      pipelineStageId: '550e8400-e29b-41d4-a716-446655440013',
      valueAmount: '12000',
      valueCurrency: 'USD',
      probability: 0,
      expectedCloseAt: null,
      ownerUserId: null,
      source: 'Referral',
      closureOutcome: 'lost',
      lossReasonId: '550e8400-e29b-41d4-a716-446655440021',
      lossNotes: 'Pricing objection',
      createdAt: new Date('2026-04-10T08:00:00.000Z'),
      updatedAt: new Date('2026-04-10T08:00:00.000Z'),
      deletedAt: null,
      people: [] as any,
      companies: [] as any,
      activities: [] as any,
      comments: [] as any,
      stageTransitions: [] as any,
    }

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
        if (ctor === CustomerDeal && where.id === existingDeal.id) return existingDeal
        if (ctor === CustomerPipelineStage) return null
        if (ctor === CustomerDealStageTransition) return null
        if (ctor === CustomerDictionaryEntry) return null
        return null
      }),
      find: jest.fn(async () => []),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      upsert: jest.fn(async (ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: (inner: typeof em) => Promise<unknown>) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      getReference: jest.fn(),
      remove: jest.fn(),
    }

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })

    await handler.execute!(
      {
        id: existingDeal.id,
        status: 'closed',
      },
      ctx,
    )

    expect(existingDeal.status).toBe('closed')
    expect(existingDeal.closureOutcome).toBe('lost')
    expect(existingDeal.lossReasonId).toBe('550e8400-e29b-41d4-a716-446655440021')
    expect(existingDeal.lossNotes).toBe('Pricing objection')
  })

  it.each(['Closed', 'CLOSED'])(
    'keeps closure state when a closed deal is saved with the %s status spelling',
    async (statusSpelling) => {
      const handler = commandRegistry.get('customers.deals.update') as CommandHandler
      expect(handler).toBeDefined()

      const existingDeal: CustomerDeal = {
        id: '550e8400-e29b-41d4-a716-446655440000',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        title: 'Expansion renewal',
        description: null,
        status: 'loose',
        pipelineStage: 'Lost',
        pipelineId: '550e8400-e29b-41d4-a716-446655440010',
        pipelineStageId: '550e8400-e29b-41d4-a716-446655440013',
        valueAmount: '12000',
        valueCurrency: 'USD',
        probability: 0,
        expectedCloseAt: null,
        ownerUserId: null,
        source: 'Referral',
        closureOutcome: 'lost',
        lossReasonId: '550e8400-e29b-41d4-a716-446655440021',
        lossNotes: 'Pricing objection',
        createdAt: new Date('2026-04-10T08:00:00.000Z'),
        updatedAt: new Date('2026-04-10T08:00:00.000Z'),
        deletedAt: null,
        people: [] as any,
        companies: [] as any,
        activities: [] as any,
        comments: [] as any,
        stageTransitions: [] as any,
      }

      const em = {
        fork: () => em,
        findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
          if (ctor === CustomerDeal && where.id === existingDeal.id) return existingDeal
          if (ctor === CustomerPipelineStage) return null
          if (ctor === CustomerDealStageTransition) return null
          if (ctor === CustomerDictionaryEntry) return null
          return null
        }),
        find: jest.fn(async () => []),
        nativeDelete: jest.fn(async () => {}),
        create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      upsert: jest.fn(async (ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
        persist: jest.fn(() => {}),
        flush: jest.fn(async () => {}),
        transactional: jest.fn(async (fn: (inner: typeof em) => Promise<unknown>) => fn(em)),
        begin: jest.fn().mockResolvedValue(undefined),
        commit: jest.fn().mockResolvedValue(undefined),
        rollback: jest.fn().mockResolvedValue(undefined),
        getReference: jest.fn(),
        remove: jest.fn(),
      }

      const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
        setCustomFields: jest.fn(async () => {}),
        emitOrmEntityEvent: jest.fn(async () => {}),
      }

      const ctx = createMockContext({ em, dataEngine })

      await handler.execute!(
        {
          id: existingDeal.id,
          status: statusSpelling,
        },
        ctx,
      )

      expect(existingDeal.status).toBe('closed')
      expect(existingDeal.closureOutcome).toBe('lost')
      expect(existingDeal.lossReasonId).toBe('550e8400-e29b-41d4-a716-446655440021')
      expect(existingDeal.lossNotes).toBe('Pricing objection')
    },
  )

  it('keeps loss columns intact when a never-closed deal echoes its open status', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()

    const existingDeal: CustomerDeal = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Expansion renewal',
      description: null,
      status: 'open',
      pipelineStage: 'Discovery',
      pipelineId: '550e8400-e29b-41d4-a716-446655440010',
      pipelineStageId: '550e8400-e29b-41d4-a716-446655440011',
      valueAmount: '12000',
      valueCurrency: 'USD',
      probability: 65,
      expectedCloseAt: null,
      ownerUserId: null,
      source: 'Referral',
      closureOutcome: null,
      lossReasonId: '550e8400-e29b-41d4-a716-446655440021',
      lossNotes: 'Pricing objection',
      createdAt: new Date('2026-04-10T08:00:00.000Z'),
      updatedAt: new Date('2026-04-10T08:00:00.000Z'),
      deletedAt: null,
      people: [] as any,
      companies: [] as any,
      activities: [] as any,
      comments: [] as any,
      stageTransitions: [] as any,
    }

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
        if (ctor === CustomerDeal && where.id === existingDeal.id) return existingDeal
        if (ctor === CustomerPipelineStage) return null
        if (ctor === CustomerDealStageTransition) return null
        if (ctor === CustomerDictionaryEntry) return null
        return null
      }),
      find: jest.fn(async () => []),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      upsert: jest.fn(async (ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: (inner: typeof em) => Promise<unknown>) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      getReference: jest.fn(),
      remove: jest.fn(),
    }

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })

    await handler.execute!(
      {
        id: existingDeal.id,
        status: 'open',
      },
      ctx,
    )

    expect(existingDeal.status).toBe('open')
    expect(existingDeal.closureOutcome).toBeNull()
    expect(existingDeal.lossReasonId).toBe('550e8400-e29b-41d4-a716-446655440021')
    expect(existingDeal.lossNotes).toBe('Pricing objection')
  })

  it('skips transition persistence when the stage transition table is missing', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()

    const existingDeal: CustomerDeal = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Expansion renewal',
      description: null,
      status: 'open',
      pipelineStage: 'Discovery',
      pipelineId: '550e8400-e29b-41d4-a716-446655440010',
      pipelineStageId: '550e8400-e29b-41d4-a716-446655440011',
      valueAmount: '12000',
      valueCurrency: 'USD',
      probability: 65,
      expectedCloseAt: null,
      ownerUserId: null,
      source: 'Referral',
      closureOutcome: null,
      lossReasonId: null,
      lossNotes: null,
      createdAt: new Date('2026-04-10T08:00:00.000Z'),
      updatedAt: new Date('2026-04-10T08:00:00.000Z'),
      deletedAt: null,
      people: [] as any,
      companies: [] as any,
      activities: [] as any,
      comments: [] as any,
      stageTransitions: [] as any,
    }

    const stageTwo: CustomerPipelineStage = {
      id: '550e8400-e29b-41d4-a716-446655440012',
      pipelineId: '550e8400-e29b-41d4-a716-446655440010',
      label: 'Proposal',
      order: 2,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      isDefault: false,
      winProbability: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as CustomerPipelineStage

    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
        if (ctor === CustomerDeal && where.id === existingDeal.id) return existingDeal
        if (ctor === CustomerPipeline && where.id === existingDeal.pipelineId) return { id: existingDeal.pipelineId, tenantId: existingDeal.tenantId, organizationId: existingDeal.organizationId }
        if (ctor === CustomerPipelineStage && where.id === stageTwo.id) return stageTwo
        if (ctor === CustomerDealStageTransition) {
          const error = new Error('relation "customer_deal_stage_transitions" does not exist') as Error & { code?: string }
          error.code = '42P01'
          throw error
        }
        if (ctor === CustomerDictionaryEntry) return null
        return null
      }),
      find: jest.fn(async () => []),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      upsert: jest.fn(async (ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (fn: (inner: typeof em) => Promise<unknown>) => fn(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      getReference: jest.fn(),
      remove: jest.fn(),
    }

    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }

    const ctx = createMockContext({ em, dataEngine })
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await handler.execute!(
      {
        id: '550e8400-e29b-41d4-a716-446655440000',
        pipelineStageId: '550e8400-e29b-41d4-a716-446655440012',
      },
      ctx,
    )

    expect(result).toEqual({ dealId: '550e8400-e29b-41d4-a716-446655440000' })
    expect(existingDeal.pipelineStageId).toBe('550e8400-e29b-41d4-a716-446655440012')
    expect(existingDeal.pipelineStage).toBe('Proposal')
    expect(em.persist).not.toHaveBeenCalledWith(
      expect.objectContaining({
        __entity: CustomerDealStageTransition,
      }),
    )

    warnSpy.mockRestore()
  })

  it('rejects a primary person that is not included in the deal people', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const existingDeal = {
      id: '550e8400-e29b-41d4-a716-446655440000',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Expansion renewal',
      description: null,
      status: 'open',
      pipelineStage: 'Discovery',
      pipelineId: null,
      pipelineStageId: null,
      valueAmount: null,
      valueCurrency: null,
      probability: null,
      expectedCloseAt: null,
      ownerUserId: null,
      source: null,
      closureOutcome: null,
      lossReasonId: null,
      lossNotes: null,
      createdAt: new Date('2026-04-10T08:00:00.000Z'),
      updatedAt: new Date('2026-04-10T08:00:00.000Z'),
      deletedAt: null,
    } as unknown as CustomerDeal
    const em = {
      fork: () => em,
      findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
        if (ctor === CustomerDeal && where.id === existingDeal.id) return existingDeal
        return null
      }),
      find: jest.fn(async () => []),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      upsert: jest.fn(async (ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
      persist: jest.fn(() => {}),
      flush: jest.fn(async () => {}),
      transactional: jest.fn(async (run: (inner: typeof em) => Promise<unknown>) => run(em)),
      begin: jest.fn().mockResolvedValue(undefined),
      commit: jest.fn().mockResolvedValue(undefined),
      rollback: jest.fn().mockResolvedValue(undefined),
      getReference: jest.fn(),
      remove: jest.fn(),
    }
    const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> = {
      setCustomFields: jest.fn(async () => {}),
      emitOrmEntityEvent: jest.fn(async () => {}),
    }
    const ctx = createMockContext({ em, dataEngine })

    await expect(handler.execute!(
      {
        id: existingDeal.id,
        personIds: ['550e8400-e29b-41d4-a716-446655440020'],
        primaryPersonEntityId: '550e8400-e29b-41d4-a716-446655440021',
      },
      ctx,
    )).rejects.toMatchObject({
      status: 400,
      body: { error: 'Primary person must be linked to the deal' },
    })
    expect(em.nativeDelete).not.toHaveBeenCalled()
  })
})


describe('deal closure replay authorization', () => {
  it.each([
    ['lost', 'lost', false, true],
    ['won', 'won', true, true],
    ['closed', null, false, true],
    ['archived', null, false, true],
    ['open', 'lost', false, true],
    ['lost', 'lost', false, false],
  ] as const)('checks closure undo from %s / %s (allowed: %s, restores open: %s)', async (status, closureOutcome, allowed, restoresOpen) => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const record = Object.assign(new CustomerDeal(), {
      id: '550e8400-e29b-41d4-a716-446655440000',
      tenantId: 'tenant-1', organizationId: 'org-1', title: 'Closed deal',
      status, closureOutcome, lossNotes: 'Keep on denial',
      pipelineId: null, pipelineStageId: null, pipelineStage: null,
      createdAt: new Date('2026-04-10T08:00:00Z'), updatedAt: new Date('2026-04-10T08:00:00Z'),
    })
    const em = {
      fork: () => em,
      findOne: jest.fn(async (entity: unknown, _where: unknown, options?: { refresh?: boolean }) =>
        entity === CustomerDeal ? options?.refresh ? record : Object.assign(new CustomerDeal(), record, { status: 'open', closureOutcome: null }) : null),
      find: jest.fn(async () => []),
      flush: jest.fn(async () => {}),
      begin: jest.fn(async () => {}), commit: jest.fn(async () => {}), rollback: jest.fn(async () => {}),
      nativeDelete: jest.fn(async () => 0), persist: jest.fn(),
    }
    const dataEngine = { setCustomFields: jest.fn(async () => {}), emitOrmEntityEvent: jest.fn(async () => {}) }
    const ctx = createMockContext({ em, dataEngine })
    const userHasAllFeaturesWithEntityManager = jest.fn(async () => allowed)
    const resolve = ctx.container.resolve.bind(ctx.container)
    ctx.container.resolve = ((token: string) => token === 'rbacService'
      ? { userHasAllFeaturesWithEntityManager } : resolve(token)) as typeof ctx.container.resolve
    const before = {
      deal: { ...record, status: restoresOpen ? 'open' : 'lost', closureOutcome: restoresOpen ? null : 'lost', lossNotes: null },
      transitions: [], people: [], companies: [], custom: {}, primaryPersonEntityId: null,
    }
    const undo = () => handler.undo!({ logEntry: { commandPayload: { undo: { before } } }, ctx } as never)
    if (restoresOpen && !allowed) {
      await expect(undo()).rejects.toMatchObject({ status: 403 })
      expect(record).toMatchObject({ status, closureOutcome, lossNotes: 'Keep on denial' })
      expect(em.flush).not.toHaveBeenCalled()
      expect(em.persist).not.toHaveBeenCalled()
      expect(em.nativeDelete).not.toHaveBeenCalled()
      expect(em.commit).not.toHaveBeenCalled()
      expect(em.rollback).toHaveBeenCalled()
      expect(dataEngine.setCustomFields).not.toHaveBeenCalled()
      expect(dataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
    } else {
      await undo()
      expect(record.status).toBe(before.deal.status)
      expect(record.closureOutcome).toBe(before.deal.closureOutcome)
      expect(em.commit).toHaveBeenCalled()
    }
    expect(em.findOne).toHaveBeenCalledWith(CustomerDeal, {
      id: record.id, tenantId: record.tenantId, organizationId: record.organizationId,
    }, expect.objectContaining({ refresh: true, lockMode: expect.anything() }))
    if (restoresOpen) {
      expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(em, ctx.auth!.sub,
        ['customers.deals.manage', 'sales.reopen'], { tenantId: record.tenantId, organizationId: record.organizationId })
    } else {
      expect(userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
    }
  })

  it('rejects a generic status write when the locked refresh has a newer version', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const initial = Object.assign(new CustomerDeal(), {
      id: '550e8400-e29b-41d4-a716-446655440000', tenantId: 'tenant-1', organizationId: 'org-1',
      status: 'lost', closureOutcome: 'lost', updatedAt: new Date('2026-04-10T08:00:00Z'),
    })
    const current = Object.assign(new CustomerDeal(), initial, { updatedAt: new Date('2026-04-10T09:00:00Z') })
    const em = {
      fork: () => em,
      findOne: jest.fn().mockResolvedValueOnce(initial).mockResolvedValue(current),
      flush: jest.fn(async () => {}), begin: jest.fn(async () => {}),
      commit: jest.fn(async () => {}), rollback: jest.fn(async () => {}),
    }
    const dataEngine = { setCustomFields: jest.fn(async () => {}), emitOrmEntityEvent: jest.fn(async () => {}) }
    const ctx = createMockContext({ em, dataEngine })
    ctx.request = new Request('http://localhost/api/customers/deals', {
      headers: { 'x-om-ext-optimistic-lock-expected-updated-at': initial.updatedAt.toISOString() },
    })
    await expect(handler.execute!({ id: initial.id, status: 'open' }, ctx)).rejects.toMatchObject({
      status: 409, body: { currentUpdatedAt: current.updatedAt.toISOString() },
    })
    expect(current.status).toBe('lost')
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
    expect(dataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
  })

  it('rejects an unauthorized generic reopen with 403 before checking optimistic lock version', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const initial = Object.assign(new CustomerDeal(), {
      id: '550e8400-e29b-41d4-a716-446655440000', tenantId: 'tenant-1', organizationId: 'org-1',
      status: 'lost', closureOutcome: 'lost', updatedAt: new Date('2026-04-10T08:00:00Z'),
    })
    const current = Object.assign(new CustomerDeal(), initial, { updatedAt: new Date('2026-04-10T09:00:00Z') })
    const em = {
      fork: () => em,
      findOne: jest.fn().mockResolvedValueOnce(initial).mockResolvedValue(current),
      flush: jest.fn(async () => {}), begin: jest.fn(async () => {}),
      commit: jest.fn(async () => {}), rollback: jest.fn(async () => {}),
    }
    const dataEngine = { setCustomFields: jest.fn(async () => {}), emitOrmEntityEvent: jest.fn(async () => {}) }
    const ctx = createMockContext({ em, dataEngine })
    const resolve = ctx.container.resolve.bind(ctx.container)
    ctx.container.resolve = ((token: string) => token === 'rbacService'
      ? { userHasAllFeaturesWithEntityManager: jest.fn(async () => false) }
      : resolve(token)) as typeof ctx.container.resolve
    ctx.request = new Request('http://localhost/api/customers/deals', {
      headers: { 'x-om-ext-optimistic-lock-expected-updated-at': initial.updatedAt.toISOString() },
    })
    await expect(handler.execute!({ id: initial.id, status: 'open' }, ctx)).rejects.toMatchObject({
      status: 403,
    })
    expect(current.status).toBe('lost')
    expect(em.flush).not.toHaveBeenCalled()
    expect(em.commit).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalled()
    expect(dataEngine.emitOrmEntityEvent).not.toHaveBeenCalled()
  })
})
