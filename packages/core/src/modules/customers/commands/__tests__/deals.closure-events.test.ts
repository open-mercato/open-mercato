jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (emInstance: EmLike, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.find(entity, filters, opts),
  findOneWithDecryption: (emInstance: EmLike, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.findOne(entity, filters, opts),
}))

import '@open-mercato/core/modules/customers/commands'
import { LockMode } from '@mikro-orm/core'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { CustomerDeal, CustomerDictionaryEntry, CustomerPipeline, CustomerPipelineStage } from '../../data/entities'

type EmLike = {
  find: (...args: unknown[]) => Promise<unknown>
  findOne: (...args: unknown[]) => Promise<unknown>
}

type EmitCall = {
  event: string
  payload: Record<string, unknown>
  options?: Record<string, unknown>
}

const DEAL_ID = '550e8400-e29b-41d4-a716-446655440000'
const AUTHOR_USER_ID = '550e8400-e29b-41d4-a716-446655440099'
const TARGET_STAGE_ID = '550e8400-e29b-41d4-a716-446655440012'

function createKyselyStub() {
  const chain: Record<string, unknown> = {}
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
  chain.execute = jest.fn(async () => [])
  return {
    selectFrom: jest.fn(() => chain),
    insertInto: jest.fn(() => chain),
    updateTable: jest.fn(() => chain),
    deleteFrom: jest.fn(() => chain),
  }
}

function createDeal(status: string): CustomerDeal {
  return {
    id: DEAL_ID,
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    title: 'Expansion renewal',
    description: null,
    status,
    pipelineStage: 'Discovery',
    pipelineId: '550e8400-e29b-41d4-a716-446655440010',
    pipelineStageId: '550e8400-e29b-41d4-a716-446655440011',
    valueAmount: '12000',
    valueCurrency: 'USD',
    probability: 65,
    expectedCloseAt: null,
    ownerUserId: '550e8400-e29b-41d4-a716-446655440077',
    source: 'Referral',
    closureOutcome: null,
    lossReasonId: null,
    lossNotes: null,
    createdAt: new Date('2026-04-10T08:00:00.000Z'),
    updatedAt: new Date('2026-04-10T08:00:00.000Z'),
    deletedAt: null,
    people: [],
    companies: [],
    activities: [],
    comments: [],
    stageTransitions: [],
  } as unknown as CustomerDeal
}

function createHarness(deal: CustomerDeal, targetLabel?: string, lockedDeal = deal): { ctx: CommandRuntimeContext; emitCalls: EmitCall[] } {
  const emitCalls: EmitCall[] = []

  const em: Record<string, unknown> = {
    getKysely: jest.fn(() => createKyselyStub()),
    findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>, options?: { lockMode?: LockMode; refresh?: boolean }) => {
      if (ctor === CustomerDeal && where.id === deal.id) {
        return options?.lockMode === LockMode.PESSIMISTIC_WRITE && options.refresh ? lockedDeal : deal
      }
      if (ctor === CustomerPipelineStage && where.id === TARGET_STAGE_ID && targetLabel) {
        return { id: TARGET_STAGE_ID, pipelineId: deal.pipelineId, label: targetLabel, order: 1 }
      }
      if (ctor === CustomerDictionaryEntry) return { value: where.normalizedValue }
      if (ctor === CustomerPipeline && where.id === deal.pipelineId) return { id: deal.pipelineId }
      if (ctor === CustomerPipelineStage && where.id === deal.pipelineStageId) {
        return { id: deal.pipelineStageId, pipelineId: deal.pipelineId, label: deal.pipelineStage, order: 0 }
      }
      return null
    }),
    find: jest.fn(async () => []),
    nativeDelete: jest.fn(async () => {}),
    create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
    persist: jest.fn(() => {}),
    flush: jest.fn(async () => {}),
    transactional: jest.fn(async (fn: (inner: unknown) => Promise<unknown>) => fn(em)),
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    getReference: jest.fn(),
    remove: jest.fn(),
  }
  em.fork = jest.fn(() => em)

  const dataEngine: Pick<DataEngine, 'setCustomFields' | 'emitOrmEntityEvent'> & Record<string, unknown> = {
    setCustomFields: jest.fn(async () => {}),
    emitOrmEntityEvent: jest.fn(async () => {}),
  }
  const pendingOrmChanges: unknown[] = []
  dataEngine.markOrmEntityChange = jest.fn((entry: { entity?: unknown }) => {
    if (!entry || !entry.entity) return
    pendingOrmChanges.push(entry)
  })
  dataEngine.flushOrmEntityChanges = jest.fn(async () => {
    while (pendingOrmChanges.length > 0) {
      await dataEngine.emitOrmEntityEvent(pendingOrmChanges.shift() as never)
    }
  })

  const eventBus = {
    emitEvent: jest.fn(async (event: string, payload: Record<string, unknown>, options?: Record<string, unknown>) => {
      emitCalls.push({ event, payload, options })
    }),
  }

  const container = {
    resolve: (token: string) => {
      if (token === 'moduleConfigService') return undefined
      switch (token) {
        case 'em':
          return em
        case 'rbacService':
          return { userHasAllFeaturesWithEntityManager: async () => true }
        case 'dataEngine':
          return dataEngine
        case 'eventBus':
          return eventBus
        default:
          throw new Error(`Unexpected dependency: ${token}`)
      }
    },
  }

  const ctx = {
    container,
    auth: {
      sub: AUTHOR_USER_ID,
      tenantId: 'tenant-1',
      orgId: 'org-1',
    },
    selectedOrganizationId: 'org-1',
    organizationScope: null,
    organizationIds: null,
    request: undefined,
  } as unknown as CommandRuntimeContext

  return { ctx, emitCalls }
}

function findClosureEmit(emitCalls: EmitCall[], event: string): EmitCall | undefined {
  return emitCalls.find((call) => call.event === event)
}

describe('customers.deals.update closure event scope', () => {
  afterEach(() => {
    jest.clearAllMocks()
    jest.useRealTimers()
  })

  it('closes through an unchanged stage, preserves the first close across retries and corrections, and starts a fresh cycle after reopening', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const deal = createDeal('open')
    const { ctx, emitCalls } = createHarness(deal)
    const update = (values: Record<string, unknown>) => handler.execute!({
      id: DEAL_ID, pipelineId: deal.pipelineId, pipelineStageId: deal.pipelineStageId, ...values,
    }, ctx)
    const first = new Date('2026-06-30T23:59:59Z')
    jest.useFakeTimers({ now: first })
    await update({ status: 'lost', lossReasonId: AUTHOR_USER_ID, lossNotes: 'No budget' })
    expect(deal).toMatchObject({ closureOutcome: 'lost', lossNotes: 'No budget', closedAt: first })
    const next = new Date('2026-07-01T00:00:01Z')
    jest.setSystemTime(next)
    await update({ title: 'Revised title' })
    await update({ status: 'loose' })
    expect(deal.closedAt).toEqual(first)
    await update({ status: 'win' })
    await update({ status: 'won' })
    expect(deal).toMatchObject({ status: 'win', closureOutcome: 'won', closedAt: first, lossReasonId: null, lossNotes: null })
    expect(emitCalls.filter(({ event }) => event === 'customers.deal.won')).toHaveLength(1)
    expect(emitCalls.filter(({ event }) => event === 'customers.deal.lost')).toHaveLength(1)
    await update({ status: 'open' })
    expect(deal).toMatchObject({ closedAt: null, closureOutcome: null })
    await update({ status: 'win' })
    expect(deal.closedAt).toEqual(next)
    expect(emitCalls.filter(({ event }) => event === 'customers.deal.won')).toHaveLength(2)
  })

  it('rejects a conflicting explicit outcome before applying any changes', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const deal = createDeal('open')
    const { ctx, emitCalls } = createHarness(deal)
    await expect(handler.execute!({ id: DEAL_ID, status: 'lost', closureOutcome: 'won' }, ctx)).rejects.toMatchObject({ status: 400 })
    expect(deal).toMatchObject({ status: 'open', closureOutcome: null })
    expect(emitCalls).toHaveLength(0)
  })

  it.each([
    { status: 'open', outcome: 'won', target: 'Closed Lost' },
    { status: 'loose', outcome: null, target: 'Won' },
  ] as const)('rejects a stage-only move to $target against the locked outcome', async ({ status, outcome, target }) => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const current = createDeal(status)
    current.closureOutcome = outcome
    current.closedAt = new Date('2026-04-15T00:00:00Z')
    const before = { ...current }
    const { ctx, emitCalls } = createHarness(createDeal('open'), target, current)
    await expect(handler.execute!({ id: DEAL_ID, pipelineStageId: TARGET_STAGE_ID }, ctx))
      .rejects.toMatchObject({ status: 400, body: { code: 'DEAL_OUTCOME_CONFLICT' } })
    expect(current).toEqual(before)
    expect(emitCalls).toHaveLength(0)
  })

  it('keeps an open deal open when the operator only changes its Kanban lane', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const deal = createDeal('open')
    const { ctx, emitCalls } = createHarness(deal, 'Won')
    await handler.execute!({ id: DEAL_ID, pipelineStageId: TARGET_STAGE_ID }, ctx)
    expect(deal).toMatchObject({ pipelineStageId: TARGET_STAGE_ID, status: 'open', closureOutcome: null })
    expect(deal.closedAt).toBeUndefined()
    expect(emitCalls).toHaveLength(0)
  })

  it('passes trusted tenant and organization scope in the emit options for a won deal', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()

    const deal = createDeal('open')
    const { ctx, emitCalls } = createHarness(deal)

    await handler.execute!({ id: DEAL_ID, status: 'win' }, ctx)

    const emitted = findClosureEmit(emitCalls, 'customers.deal.won')
    expect(emitted).toBeDefined()
    expect(emitted!.options).toMatchObject({
      persistent: true,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(emitted!.payload).toMatchObject({
      id: DEAL_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('passes trusted tenant and organization scope in the emit options for a lost deal', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()

    const deal = createDeal('open')
    const { ctx, emitCalls } = createHarness(deal)

    await handler.execute!({ id: DEAL_ID, status: 'loose' }, ctx)

    const emitted = findClosureEmit(emitCalls, 'customers.deal.lost')
    expect(emitted).toBeDefined()
    expect(emitted!.options).toMatchObject({
      persistent: true,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    expect(emitted!.payload).toMatchObject({
      id: DEAL_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('passes trusted scope when a deal moves straight from won to lost', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()

    const deal = createDeal('win')
    const { ctx, emitCalls } = createHarness(deal)

    await handler.execute!({ id: DEAL_ID, status: 'loose' }, ctx)

    expect(findClosureEmit(emitCalls, 'customers.deal.won')).toBeUndefined()
    const emitted = findClosureEmit(emitCalls, 'customers.deal.lost')
    expect(emitted).toBeDefined()
    expect(emitted!.options).toMatchObject({
      persistent: true,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('does not emit a closure event when the status is unchanged', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    expect(handler).toBeDefined()

    const deal = createDeal('win')
    const { ctx, emitCalls } = createHarness(deal)

    await handler.execute!({ id: DEAL_ID, status: 'win' }, ctx)

    expect(findClosureEmit(emitCalls, 'customers.deal.won')).toBeUndefined()
    expect(findClosureEmit(emitCalls, 'customers.deal.lost')).toBeUndefined()
  })

  it('emits customers.deal.won once on case-variant open -> WON transition (#11100)', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const deal = createDeal('open')
    const { ctx, emitCalls } = createHarness(deal)

    await handler.execute!({ id: DEAL_ID, status: 'WON' }, ctx)

    const wonEmits = emitCalls.filter((call) => call.event === 'customers.deal.won')
    expect(wonEmits).toHaveLength(1)
    expect(findClosureEmit(emitCalls, 'customers.deal.lost')).toBeUndefined()
  })

  it.each([
    ['win', 'won'],
    ['won', 'win'],
    ['win', 'WON'],
    ['loose', 'lost'],
    ['lost', 'loose'],
    ['lost', 'LOST'],
  ])('does not emit a duplicate closure event on alias-only update %s -> %s (#11100)', async (fromStatus, toStatus) => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const deal = createDeal(fromStatus)
    const { ctx, emitCalls } = createHarness(deal)

    await handler.execute!({ id: DEAL_ID, status: toStatus }, ctx)

    expect(findClosureEmit(emitCalls, 'customers.deal.won')).toBeUndefined()
    expect(findClosureEmit(emitCalls, 'customers.deal.lost')).toBeUndefined()
  })

  it('emits customers.deal.lost once when moving from won alias to lost (#11100)', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const deal = createDeal('won')
    const { ctx, emitCalls } = createHarness(deal)

    await handler.execute!({ id: DEAL_ID, status: 'lost' }, ctx)

    expect(findClosureEmit(emitCalls, 'customers.deal.won')).toBeUndefined()
    expect(emitCalls.filter((call) => call.event === 'customers.deal.lost')).toHaveLength(1)
  })

  it('emits no closure event when moving to an unknown tenant neutral status (#11100)', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const deal = createDeal('open')
    const { ctx, emitCalls } = createHarness(deal)

    await handler.execute!({ id: DEAL_ID, status: 'negotiation_custom' }, ctx)

    expect(findClosureEmit(emitCalls, 'customers.deal.won')).toBeUndefined()
    expect(findClosureEmit(emitCalls, 'customers.deal.lost')).toBeUndefined()
  })

  it('does not duplicate a closure event when a deal already has closureOutcome won and status is normalized to win (#11100)', async () => {
    const handler = commandRegistry.get('customers.deals.update') as CommandHandler
    const deal = createDeal('open')
    deal.closureOutcome = 'won'
    const { ctx, emitCalls } = createHarness(deal)

    await handler.execute!({ id: DEAL_ID, status: 'win' }, ctx)

    expect(findClosureEmit(emitCalls, 'customers.deal.won')).toBeUndefined()
    expect(findClosureEmit(emitCalls, 'customers.deal.lost')).toBeUndefined()
  })
})
