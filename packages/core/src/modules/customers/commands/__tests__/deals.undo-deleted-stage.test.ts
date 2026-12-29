jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (emInstance: FinderEm, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.find(entity, filters, opts),
  findOneWithDecryption: (emInstance: FinderEm, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.findOne(entity, filters, opts),
}))

import '@open-mercato/core/modules/customers/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type {
  CommandHandler,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import {
  CustomerActivity,
  CustomerComment,
  CustomerDeal,
  CustomerDealStageTransition,
  CustomerPipelineStage,
} from '../../data/entities'

const DEAL_ID = '550e8400-e29b-41d4-a716-446655440000'
const PIPELINE_ID = '550e8400-e29b-41d4-a716-446655440010'
const DELETED_STAGE_ID = '550e8400-e29b-41d4-a716-446655440aaa'
const LIVE_STAGE_ID = '550e8400-e29b-41d4-a716-446655440bbb'
const CURRENT_STAGE_ID = '550e8400-e29b-41d4-a716-446655440ccc'

const liveStages = new Map([
  [LIVE_STAGE_ID, { id: LIVE_STAGE_ID, pipelineId: PIPELINE_ID, label: 'Marketing Qualified Lead', order: 2 }],
  [CURRENT_STAGE_ID, { id: CURRENT_STAGE_ID, pipelineId: PIPELINE_ID, label: 'Negotiation', order: 3 }],
])

function dealSnapshot(pipelineStageId: string | null, pipelineStage: string | null) {
  return {
    deal: {
      id: DEAL_ID,
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      title: 'Expansion renewal',
      description: null,
      status: 'open',
      pipelineStage,
      pipelineId: PIPELINE_ID,
      pipelineStageId,
      valueAmount: '12000',
      valueCurrency: 'USD',
      probability: 65,
      expectedCloseAt: null,
      ownerUserId: null,
      source: 'Referral',
      closureOutcome: null,
      lossReasonId: null,
      lossNotes: null,
    },
    people: [],
    primaryPersonEntityId: null,
    companies: [],
    transitions: [],
  }
}

type FinderEm = {
  find: (entity: unknown, filters: unknown, opts?: unknown) => unknown
  findOne: (entity: unknown, filters: unknown, opts?: unknown) => unknown
}

type MockEm = {
  findOne: jest.Mock
  find: jest.Mock
  nativeDelete: jest.Mock
  create: jest.Mock
  persist: jest.Mock
  flush: jest.Mock
  transactional: jest.Mock
  begin: jest.Mock
  commit: jest.Mock
  rollback: jest.Mock
  getReference: jest.Mock
  remove: jest.Mock
  fork: jest.Mock
}

type DealFixture = ReturnType<typeof dealSnapshot>['deal'] & {
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
  people: never[]
  companies: never[]
  activities: never[]
  comments: never[]
  stageTransitions: never[]
}

function makeDeal(): CustomerDeal {
  const fixture: DealFixture = {
    ...dealSnapshot(CURRENT_STAGE_ID, 'Negotiation').deal,
    createdAt: new Date('2026-04-10T08:00:00.000Z'),
    updatedAt: new Date('2026-04-10T08:00:00.000Z'),
    deletedAt: null,
    people: [],
    companies: [],
    activities: [],
    comments: [],
    stageTransitions: [],
  }
  return fixture as unknown as CustomerDeal
}

function makeEm(existingDeal: CustomerDeal | null): MockEm {
  const em: MockEm = {
    findOne: jest.fn(async (ctor: unknown, where: Record<string, unknown>) => {
      if (ctor === CustomerDeal) return existingDeal && where.id === existingDeal.id ? existingDeal : null
      if (ctor === CustomerPipelineStage) return liveStages.get(where.id as string) ?? null
      return null
    }),
    find: jest.fn(async () => []),
    nativeDelete: jest.fn(async () => undefined),
    create: jest.fn((ctor: unknown, payload: Record<string, unknown>) => ({ __entity: ctor, ...payload })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    transactional: jest.fn(async (fn: (inner: unknown) => Promise<unknown>) => fn(em)),
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
    getReference: jest.fn((_ctor: unknown, id: string) => ({ id })),
    remove: jest.fn(),
    fork: jest.fn(() => em),
  }
  return em
}

function makeCtx(em: MockEm): CommandRuntimeContext {
  const queue: unknown[] = []
  const engine: Record<string, jest.Mock> = {
    setCustomFields: jest.fn(async () => {}),
    emitOrmEntityEvent: jest.fn(async () => {}),
    markOrmEntityChange: jest.fn((entry: { entity?: unknown } | undefined) => {
      if (entry?.entity) queue.push(entry)
    }),
  }
  engine.flushOrmEntityChanges = jest.fn(async () => {
    while (queue.length > 0) await engine.emitOrmEntityEvent(queue.shift())
  })
  const container: Pick<CommandRuntimeContext['container'], 'resolve'> = {
    resolve: <T>(token: string | symbol): T => {
      if (token === 'em') return em as T
      if (token === 'dataEngine') return engine as T
      if (token === 'eventBus' || token === 'moduleConfigService') return undefined as T
      throw new Error(`[internal] Unexpected dependency: ${String(token)}`)
    },
  }
  return {
    container: container as CommandRuntimeContext['container'],
    auth: { sub: '550e8400-e29b-41d4-a716-446655440099', tenantId: 'tenant-1', orgId: 'org-1' },
    selectedOrganizationId: 'org-1',
    organizationScope: null,
    organizationIds: null,
  }
}

function createdOf(em: MockEm, ctor: unknown): Record<string, unknown>[] {
  const calls: Array<[unknown, Record<string, unknown>]> = em.create.mock.calls
  return calls.filter(([entity]) => entity === ctor).map(([, payload]) => payload)
}

type ReplayParams = Parameters<NonNullable<CommandHandler['undo']>>[0]

function replayParams(em: MockEm, logEntry: CommandUndoLogEntry): ReplayParams {
  return { input: undefined, ctx: makeCtx(em), logEntry }
}

function handler(id: string): CommandHandler {
  const registered = commandRegistry.get(id) as CommandHandler | undefined
  if (!registered) throw new Error(`[internal] ${id} not registered`)
  return registered
}

describe('deal undo/redo with a since-deleted pipeline stage', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    { name: 'tenant', tenantId: 'foreign-tenant', organizationId: 'org-1', expectedStatus: 404 },
    { name: 'organization', tenantId: 'tenant-1', organizationId: 'foreign-org', expectedStatus: 403 },
  ])('rejects a foreign $name snapshot before any scoped lookup', async ({ tenantId, organizationId, expectedStatus }) => {
    const em = makeEm(makeDeal())
    const before = dealSnapshot(LIVE_STAGE_ID, 'Marketing Qualified Lead')
    before.deal.tenantId = tenantId
    before.deal.organizationId = organizationId

    await expect(handler('customers.deals.update').undo!(replayParams(em, {
      resourceId: DEAL_ID,
      commandPayload: { undo: { before } },
    }))).rejects.toMatchObject({ status: expectedStatus })

    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('update undo clears the stage id instead of restoring a deleted stage and records no transition', async () => {
    const deal = makeDeal()
    const em = makeEm(deal)
    const before = dealSnapshot(DELETED_STAGE_ID, 'Discovery')
    const after = dealSnapshot(CURRENT_STAGE_ID, 'Negotiation')

    await handler('customers.deals.update').undo!(replayParams(em, { resourceId: DEAL_ID, commandPayload: { undo: { before, after } } }))

    expect(deal.pipelineStageId).toBeNull()
    expect(deal.pipelineId).toBe(PIPELINE_ID)
    expect(deal.pipelineStage).toBe('Discovery')
    expect(deal.title).toBe('Expansion renewal')
    expect(createdOf(em, CustomerDealStageTransition)).toHaveLength(0)
  })

  it('update undo still restores a stage that exists and records the revert transition', async () => {
    const deal = makeDeal()
    const em = makeEm(deal)
    const before = dealSnapshot(LIVE_STAGE_ID, 'Marketing Qualified Lead')
    const after = dealSnapshot(CURRENT_STAGE_ID, 'Negotiation')

    await handler('customers.deals.update').undo!(replayParams(em, { resourceId: DEAL_ID, commandPayload: { undo: { before, after } } }))

    expect(deal.pipelineStageId).toBe(LIVE_STAGE_ID)
    expect(deal.pipelineId).toBe(PIPELINE_ID)
    expect(deal.pipelineStage).toBe('marketing_qualified_lead')
    expect(createdOf(em, CustomerDealStageTransition)).toEqual([
      expect.objectContaining({ stageId: LIVE_STAGE_ID, pipelineId: PIPELINE_ID, stageLabel: 'Marketing Qualified Lead', stageOrder: 2 }),
    ])
  })

  it('update undo re-creating a missing deal row does not write the deleted stage id', async () => {
    const em = makeEm(null)
    const before = dealSnapshot(DELETED_STAGE_ID, 'Discovery')
    const after = dealSnapshot(CURRENT_STAGE_ID, 'Negotiation')

    await handler('customers.deals.update').undo!(replayParams(em, { resourceId: DEAL_ID, commandPayload: { undo: { before, after } } }))

    const [created] = createdOf(em, CustomerDeal)
    expect(created).toEqual(expect.objectContaining({ id: DEAL_ID, pipelineId: PIPELINE_ID, pipelineStageId: null }))
    expect(createdOf(em, CustomerDealStageTransition)).toHaveLength(0)
  })

  it('create redo does not write a deleted stage id onto the re-created deal', async () => {
    const em = makeEm(null)
    const after = dealSnapshot(DELETED_STAGE_ID, 'Discovery')

    await handler('customers.deals.create').redo!(replayParams(em, { resourceId: DEAL_ID, commandPayload: { undo: { after } } }))

    const [created] = createdOf(em, CustomerDeal)
    expect(created).toEqual(expect.objectContaining({ id: DEAL_ID, pipelineId: PIPELINE_ID, pipelineStageId: null }))
  })

  it('create redo keeps a stage id that still exists', async () => {
    const em = makeEm(null)
    const after = dealSnapshot(LIVE_STAGE_ID, 'Marketing Qualified Lead')

    await handler('customers.deals.create').redo!(replayParams(em, { resourceId: DEAL_ID, commandPayload: { undo: { after } } }))

    const [created] = createdOf(em, CustomerDeal)
    expect(created).toEqual(expect.objectContaining({ pipelineStageId: LIVE_STAGE_ID, pipelineStage: 'marketing_qualified_lead' }))
  })

  it('delete undo does not write a deleted stage id onto the restored deal', async () => {
    const em = makeEm(null)
    const before = dealSnapshot(DELETED_STAGE_ID, 'Discovery')

    await handler('customers.deals.delete').undo!(replayParams(em, { resourceId: DEAL_ID, commandPayload: { undo: { before } } }))

    const [created] = createdOf(em, CustomerDeal)
    expect(created).toEqual(expect.objectContaining({ id: DEAL_ID, pipelineId: PIPELINE_ID, pipelineStageId: null }))
  })

  it('delete undo restores creation and close dates and reattaches only unchanged detached notes and activities in scope', async () => {
    const em = makeEm(null)
    const snapshot = dealSnapshot(null, null)
    const createdAt = '2026-01-05T05:30:00.001Z'
    const closedAt = '2026-05-07T04:30:00.500Z'
    const updatedAt = '2026-06-10T00:00:00.000Z'
    const before = {
      ...snapshot,
      deal: { ...snapshot.deal, status: 'win', closureOutcome: 'won', createdAt, closedAt },
      timelineLinks: {
        comments: ['comment', 'edited', 'moved'].map((id) => ({ id, updatedAt })),
        activities: [{ id: 'legacy', updatedAt }],
      },
    }
    const comment = { id: 'comment', updatedAt: new Date(updatedAt), deal: null }
    const edited = { id: 'edited', updatedAt: new Date('2026-06-11T00:00:00Z'), deal: null }
    const moved = { id: 'moved', updatedAt: new Date(updatedAt), deal: { id: 'other' } }
    const activity = { id: 'legacy', updatedAt: new Date(updatedAt), deal: null }
    em.find.mockImplementation(async (ctor: unknown) =>
      ctor === CustomerComment ? [comment, edited, moved] : ctor === CustomerActivity ? [activity] : [],
    )
    await handler('customers.deals.delete').undo!(replayParams(em, { resourceId: DEAL_ID, commandPayload: { undo: { before } } }))

    const restored = { id: DEAL_ID, createdAt: new Date(createdAt), closedAt: new Date(closedAt) }
    expect(createdOf(em, CustomerDeal)[0]).toMatchObject(restored)
    expect(comment.deal).toMatchObject(restored)
    expect(activity.deal).toMatchObject(restored)
    expect(edited.deal).toBeNull()
    expect(moved.deal.id).toBe('other')
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1', deal: null }
    expect(em.find).toHaveBeenCalledWith(CustomerComment, {
      ...scope, deletedAt: null, id: { $in: ['comment', 'edited', 'moved'] },
    }, expect.objectContaining({ refresh: true }))
    expect(em.find).toHaveBeenCalledWith(CustomerActivity, {
      ...scope, id: { $in: ['legacy'] },
    }, expect.objectContaining({ refresh: true }))
  })

  it('delete undo keeps a stage id that still exists', async () => {
    const em = makeEm(null)
    const before = dealSnapshot(LIVE_STAGE_ID, 'Marketing Qualified Lead')

    await handler('customers.deals.delete').undo!(replayParams(em, { resourceId: DEAL_ID, commandPayload: { undo: { before } } }))

    const [created] = createdOf(em, CustomerDeal)
    expect(created).toEqual(expect.objectContaining({ pipelineStageId: LIVE_STAGE_ID, pipelineStage: 'marketing_qualified_lead' }))
  })
})
