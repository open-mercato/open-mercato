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
import {
  CustomerDeal,
  CustomerPipeline,
  CustomerPipelineStage,
} from '../../data/entities'

// #12269: a stage-only move into a won/lost stage closes the deal the way a `status` write
// moves it into that stage (#5107), so closure events, reports and the Won/Lost actions agree
// with the pipeline column.

const TENANT_ID = '550e8400-e29b-41d4-a716-446655440001'
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002'
const DEAL_ID = '550e8400-e29b-41d4-a716-446655440000'
const PIPELINE_ID = '550e8400-e29b-41d4-a716-446655440010'
const OPEN_STAGE_ID = '550e8400-e29b-41d4-a716-446655440011'
const WON_STAGE_ID = '550e8400-e29b-41d4-a716-446655440012'
const LOST_STAGE_ID = '550e8400-e29b-41d4-a716-446655440013'
const LOCALIZED_WON_STAGE_ID = '550e8400-e29b-41d4-a716-446655440014'
const LOSS_REASON_ID = '550e8400-e29b-41d4-a716-446655440020'

function createKyselyStub() {
  const chain: any = {}
  for (const method of ['select', 'selectAll', 'where', 'orderBy', 'limit', 'offset', 'values', 'set', 'onConflict', 'returning']) {
    chain[method] = jest.fn(() => chain)
  }
  chain.executeTakeFirst = jest.fn(async () => undefined)
  chain.execute = jest.fn(async () => [])
  return {
    selectFrom: jest.fn(() => chain),
    insertInto: jest.fn(() => chain),
    updateTable: jest.fn(() => chain),
    deleteFrom: jest.fn(() => chain),
  }
}

function buildDeal(overrides: Partial<CustomerDeal> = {}): CustomerDeal {
  return {
    id: DEAL_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    title: 'Expansion renewal',
    description: null,
    status: 'open',
    pipelineStage: 'Negotiation',
    pipelineId: PIPELINE_ID,
    pipelineStageId: OPEN_STAGE_ID,
    valueAmount: '12000',
    valueCurrency: 'USD',
    probability: 60,
    expectedCloseAt: null,
    ownerUserId: null,
    source: null,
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
    ...overrides,
  } as CustomerDeal
}

function buildStage(id: string, label: string, order: number): CustomerPipelineStage {
  return {
    id,
    pipelineId: PIPELINE_ID,
    label,
    order,
    defaultProbability: null,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as CustomerPipelineStage
}

const STAGES = [
  buildStage(OPEN_STAGE_ID, 'Negotiation', 0),
  buildStage(WON_STAGE_ID, 'Win', 1),
  buildStage(LOST_STAGE_ID, 'Lost', 2),
  buildStage(LOCALIZED_WON_STAGE_ID, 'Wygrana', 3),
]

function setup(deal: CustomerDeal, options: { vocabulary?: Record<'won' | 'lost' | 'closed', string[]> } = {}) {
  const pipeline = {
    id: PIPELINE_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    name: 'Sales',
    isDefault: true,
    stageProbabilitiesEnabled: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as CustomerPipeline

  const em: any = {
    getKysely: () => createKyselyStub(),
    findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
      if (ctor === CustomerDeal && where.id === deal.id) return deal
      if (ctor === CustomerPipelineStage) return STAGES.find((stage) => stage.id === where.id) ?? null
      if (ctor === CustomerPipeline && where.id === pipeline.id) return pipeline
      return null
    }),
    find: jest.fn(async (ctor: unknown) => (ctor === CustomerPipelineStage ? STAGES : [])),
    nativeDelete: jest.fn(async () => {}),
    create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
    upsert: jest.fn(async (ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
    persist: jest.fn(() => {}),
    flush: jest.fn(async () => {}),
    transactional: jest.fn(async (fn: (inner: unknown) => Promise<unknown>) => fn(em)),
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    getReference: jest.fn(),
    remove: jest.fn(),
    getUnitOfWork: () => ({ computeChangeSets: () => {}, getChangeSets: () => [] }),
  }
  em.fork = () => em

  const queue: any[] = []
  const dataEngine: any = {
    setCustomFields: jest.fn(async () => {}),
    emitOrmEntityEvent: jest.fn(async () => {}),
    markOrmEntityChange: jest.fn((entry: any) => { if (entry?.entity) queue.push(entry) }),
    flushOrmEntityChanges: jest.fn(async () => { queue.length = 0 }),
  }
  const eventBus = { emitEvent: jest.fn(async () => {}) }
  // Without a module config service the command uses the built-in status vocabulary.
  const moduleConfigService = options.vocabulary
    ? {
        getRecord: jest.fn(async () => ({
          source: 'tenant',
          tenantId: TENANT_ID,
          value: options.vocabulary,
          updatedAt: null,
        })),
      }
    : undefined

  const ctx: CommandRuntimeContext = {
    container: {
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        if (token === 'eventBus') return eventBus
        if (token === 'moduleConfigService') return moduleConfigService
        throw new Error(`Unexpected dependency: ${token}`)
      },
    } as any,
    auth: { sub: '550e8400-e29b-41d4-a716-446655440099', tenantId: TENANT_ID, orgId: ORG_ID } as any,
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request: undefined as any,
  }

  return { ctx, eventBus }
}

function closureEvents(eventBus: { emitEvent: jest.Mock }): string[] {
  return eventBus.emitEvent.mock.calls
    .map(([event]) => event as string)
    .filter((event) => event === 'customers.deal.won' || event === 'customers.deal.lost')
}

function updateHandler(): CommandHandler {
  const handler = commandRegistry.get('customers.deals.update') as CommandHandler
  expect(handler).toBeDefined()
  return handler
}

describe('customers.deals.update — a stage move into a won/lost stage closes the deal (#12269)', () => {
  afterEach(() => jest.clearAllMocks())

  it('closes an open deal as won when it is moved into a won stage', async () => {
    const deal = buildDeal()
    const { ctx, eventBus } = setup(deal)
    await updateHandler().execute!({ id: DEAL_ID, pipelineStageId: WON_STAGE_ID }, ctx)
    expect(deal.pipelineStageId).toBe(WON_STAGE_ID)
    expect(deal.status).toBe('win')
    expect(deal.closureOutcome).toBe('won')
    expect(closureEvents(eventBus)).toEqual(['customers.deal.won'])
  })

  it('closes an open deal as lost and keeps the loss reason sent with the move', async () => {
    const deal = buildDeal()
    const { ctx, eventBus } = setup(deal)
    await updateHandler().execute!(
      { id: DEAL_ID, pipelineStageId: LOST_STAGE_ID, lossReasonId: LOSS_REASON_ID },
      ctx,
    )
    expect(deal.pipelineStageId).toBe(LOST_STAGE_ID)
    expect(deal.status).toBe('lost')
    expect(deal.closureOutcome).toBe('lost')
    expect(deal.lossReasonId).toBe(LOSS_REASON_ID)
    expect(closureEvents(eventBus)).toEqual(['customers.deal.lost'])
  })

  it('closes the deal when the write echoes the current status, as the deal forms do', async () => {
    const deal = buildDeal()
    const { ctx, eventBus } = setup(deal)
    await updateHandler().execute!(
      { id: DEAL_ID, pipelineStageId: WON_STAGE_ID, status: 'open' },
      ctx,
    )
    expect(deal.pipelineStageId).toBe(WON_STAGE_ID)
    expect(deal.status).toBe('win')
    expect(deal.closureOutcome).toBe('won')
    expect(closureEvents(eventBus)).toEqual(['customers.deal.won'])
  })

  it('lets a status change sent with the move decide the closure', async () => {
    const deal = buildDeal()
    const { ctx, eventBus } = setup(deal)
    await updateHandler().execute!(
      { id: DEAL_ID, pipelineStageId: WON_STAGE_ID, status: 'lost' },
      ctx,
    )
    expect(deal.pipelineStageId).toBe(WON_STAGE_ID)
    expect(deal.status).toBe('lost')
    expect(deal.closureOutcome).not.toBe('won')
    expect(closureEvents(eventBus)).toEqual(['customers.deal.lost'])
  })

  it('closes the deal when the stage label is one of the tenant\'s won status aliases', async () => {
    const deal = buildDeal()
    const { ctx, eventBus } = setup(deal, {
      vocabulary: { won: ['wygrana'], lost: ['przegrana'], closed: ['closed'] },
    })
    await updateHandler().execute!({ id: DEAL_ID, pipelineStageId: LOCALIZED_WON_STAGE_ID }, ctx)
    expect(deal.pipelineStageId).toBe(LOCALIZED_WON_STAGE_ID)
    expect(deal.status).toBe('wygrana')
    expect(deal.closureOutcome).toBe('won')
    expect(closureEvents(eventBus)).toEqual(['customers.deal.won'])
  })

  it('does not close the deal when the stage label is neither a known won/lost label nor a status alias', async () => {
    const deal = buildDeal()
    const { ctx, eventBus } = setup(deal)
    await updateHandler().execute!({ id: DEAL_ID, pipelineStageId: LOCALIZED_WON_STAGE_ID }, ctx)
    expect(deal.pipelineStageId).toBe(LOCALIZED_WON_STAGE_ID)
    expect(deal.status).toBe('open')
    expect(deal.closureOutcome).toBeNull()
    expect(closureEvents(eventBus)).toEqual([])
  })

  it.each([
    { stored: 'won', stageId: WON_STAGE_ID, outcome: 'won' as const, status: 'win' },
    { stored: 'loose', stageId: LOST_STAGE_ID, outcome: 'lost' as const, status: 'lost' },
  ])(
    'does not emit a second closure event when a `$stored` deal moves into a stage with the same outcome',
    async ({ stored, stageId, outcome, status }) => {
      const deal = buildDeal({ status: stored, closureOutcome: outcome })
      const { ctx, eventBus } = setup(deal)
      await updateHandler().execute!({ id: DEAL_ID, pipelineStageId: stageId }, ctx)
      expect(deal.pipelineStageId).toBe(stageId)
      expect(deal.status).toBe(status)
      expect(deal.closureOutcome).toBe(outcome)
      expect(closureEvents(eventBus)).toEqual([])
    },
  )

  it('emits the new closure event when a `won` deal moves into a lost stage', async () => {
    const deal = buildDeal({ status: 'won', closureOutcome: 'won' })
    const { ctx, eventBus } = setup(deal)
    await updateHandler().execute!({ id: DEAL_ID, pipelineStageId: LOST_STAGE_ID }, ctx)
    expect(deal.status).toBe('lost')
    expect(deal.closureOutcome).toBe('lost')
    expect(closureEvents(eventBus)).toEqual(['customers.deal.lost'])
  })

  it('does not close the deal again when a save echoes the stage it already sits in', async () => {
    const deal = buildDeal({ pipelineStageId: WON_STAGE_ID, pipelineStage: 'Win' })
    const { ctx, eventBus } = setup(deal)
    await updateHandler().execute!({ id: DEAL_ID, title: 'Renamed', pipelineStageId: WON_STAGE_ID }, ctx)
    expect(deal.title).toBe('Renamed')
    expect(deal.status).toBe('open')
    expect(deal.closureOutcome).toBeNull()
    expect(closureEvents(eventBus)).toEqual([])
  })
})
