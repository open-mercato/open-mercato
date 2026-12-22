import { asValue, createContainer } from 'awilix'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { CustomerDeal } from '../../data/entities'
import '../deals'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: async () => [],
  findOneWithDecryption: (em: { findOne: (entity: unknown, where: unknown) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
}))

const dealId = 'c03b1202-c159-4983-af94-49a00ac53515'
const scope = {
  tenantId: '79c30ebe-dabf-4d69-91e1-4d7133a42a45',
  organizationId: 'c43c4b95-afd8-490c-8587-900a66ddf6f7',
}
const actorId = 'ca0c8b3c-1d3e-4546-82cf-68846340a6cb'
const createDeal = commandRegistry.get('customers.deals.create')!
const updateDeal = commandRegistry.get('customers.deals.update')!
const deleteDeal = commandRegistry.get('customers.deals.delete')!
type DealRow = { id: string } & Record<string, unknown>

function harness(initial?: DealRow) {
  const rows = new Map<string, DealRow>()
  if (initial) rows.set(initial.id, initial)
  const em = {
    fork: (): unknown => em,
    find: async () => [],
    findOne: async (entity: unknown, where: { id: string; tenant?: string; deletedAt?: null }) => {
      if (entity === Organization && where.id === scope.organizationId && where.tenant === scope.tenantId && where.deletedAt === null) {
        return { id: scope.organizationId }
      }
      return entity === CustomerDeal ? rows.get(where.id) ?? null : null
    },
    nativeDelete: jest.fn(),
    create: jest.fn((_entity: unknown, fields: Record<string, unknown>) => ({ id: dealId, ...fields })),
    persist: (deal: DealRow) => rows.set(deal.id, deal),
    remove: (deal: DealRow) => rows.delete(deal.id),
    flush: jest.fn(async () => {}),
    begin: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
  }
  const markOrmEntityChange = jest.fn()
  const emitEvent = jest.fn()
  const ctx: CommandRuntimeContext = {
    container: createContainer().register({
      em: asValue(em),
      dataEngine: asValue({ markOrmEntityChange }),
      eventBus: asValue({ emitEvent }),
    }),
    auth: { sub: actorId, tenantId: scope.tenantId, orgId: scope.organizationId },
    selectedOrganizationId: scope.organizationId,
    organizationIds: null,
    organizationScope: null,
  }
  return { ctx, rows, em, markOrmEntityChange, emitEvent }
}

describe('deal owner validation', () => {
  it('rejects a missing owner before creating the deal', async () => {
    const { ctx, em } = harness()
    await expect(createDeal.execute({ ...scope, title: 'New deal', ownerUserId: actorId }, ctx)).rejects.toMatchObject({ status: 400 })
    expect(em.create).not.toHaveBeenCalled()
  })

  it('rejects a missing replacement owner before updating the deal', async () => {
    const { ctx, em } = harness({ id: dealId, ...scope })
    await expect(updateDeal.execute({ id: dealId, ownerUserId: actorId }, ctx)).rejects.toMatchObject({ status: 400 })
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('deal type in deal command history', () => {
  it.each([
    { fields: { dealType: 'Expansion,EMEA' }, expected: 'Expansion,EMEA' },
    { fields: { dealType: null }, expected: null },
    { fields: {}, expected: null },
  ])('creates, snapshots, undoes and redoes a deal with $fields', async ({ fields, expected }) => {
    const { ctx, rows, em, markOrmEntityChange } = harness()
    const input = { ...scope, title: 'Partner expansion', ...fields }
    const result = await createDeal.execute(input, ctx)
    expect(rows.get(dealId)?.dealType).toBe(expected)
    const after = await createDeal.captureAfter!(input, result, ctx)
    expect(after).toMatchObject({ deal: { dealType: expected } })
    const log = await createDeal.buildLog!({ input, result, ctx, snapshots: { after } })
    const replay = { ctx, input, logEntry: { resourceId: log!.resourceId, commandPayload: log!.payload } }

    markOrmEntityChange.mockClear()
    await createDeal.undo!(replay)
    expect(rows.size).toBe(0)
    expect(markOrmEntityChange).toHaveBeenCalledTimes(1)
    expect(markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({
      action: 'deleted',
      entity: expect.objectContaining({ id: dealId, dealType: expected }),
      identifiers: { id: dealId, ...scope },
      indexer: { entityType: 'customers:customer_deal' },
      events: expect.objectContaining({ module: 'customers', entity: 'deal', persistent: true }),
    }))

    await expect(createDeal.redo!(replay)).resolves.toEqual({ dealId })
    expect(em.create).toHaveBeenLastCalledWith(CustomerDeal, expect.objectContaining({ id: dealId, dealType: expected }))
    expect(rows.size).toBe(1)
    expect(rows.get(dealId)?.dealType).toBe(expected)
  })

  it('only queues create-undo deletion side effects after the write succeeds', async () => {
    const { ctx, em, markOrmEntityChange } = harness({ id: dealId, ...scope })
    em.flush.mockRejectedValueOnce(new Error('flush failed'))
    await expect(createDeal.undo!({ ctx, input: {}, logEntry: { resourceId: dealId } })).rejects.toThrow('flush failed')
    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('classifies a won deal without changing other fields or emitting closure events', async () => {
    const deal = {
      id: dealId, ...scope, title: 'Account expansion', dealType: 'upsell',
      status: 'won', closureOutcome: 'won', lossReasonId: null, lossNotes: 'Historic note',
      pipelineStage: 'Closed Won', pipelineStageId: '5592dc41-7309-4cd7-adae-938190b140b7',
      pipelineId: '5b851824-2a7f-4b89-8b95-60a088f741d1', probability: 100,
      expectedCloseAt: new Date('2026-03-01'), valueAmount: '4500.00', valueCurrency: 'EUR',
      ownerUserId: actorId, source: 'Partner',
    }
    const expected = { ...deal, dealType: 'renewal' }
    const { ctx, emitEvent, em, markOrmEntityChange } = harness(deal)

    await updateDeal.execute({ id: dealId, dealType: 'renewal' }, ctx)

    expect(deal).toEqual(expected)
    expect(emitEvent).not.toHaveBeenCalled()
    expect(em.create).not.toHaveBeenCalled()
    expect(markOrmEntityChange).toHaveBeenCalledTimes(1)
    expect(markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'updated' }))
  })

  it('preserves an omitted type, clears an explicit null, then undoes and replays the clear', async () => {
    const { ctx, rows } = harness({ id: dealId, ...scope, title: 'Offer', status: 'open', dealType: 'Renewal' })
    await updateDeal.execute({ id: dealId, title: 'Revised offer' }, ctx)
    expect(rows.get(dealId)?.dealType).toBe('Renewal')

    const input = { id: dealId, dealType: null }
    const snapshots = await updateDeal.prepare!(input, ctx)
    expect(snapshots).toMatchObject({ before: { deal: { dealType: 'Renewal' } } })
    const result = await updateDeal.execute(input, ctx)
    expect(rows.get(dealId)?.dealType).toBeNull()
    const log = await updateDeal.buildLog!({ input, result, ctx, snapshots: snapshots! })
    expect(log!.snapshotAfter).toMatchObject({ deal: { dealType: null } })
    await updateDeal.undo!({ ctx, input, logEntry: { commandPayload: log!.payload } })
    expect(rows.get(dealId)?.dealType).toBe('Renewal')
    await updateDeal.execute(input, ctx)
    expect(rows.get(dealId)?.dealType).toBeNull()
  })

  it('rebuilds the typed deal on delete undo and replays its deletion', async () => {
    const { ctx, rows } = harness({ id: dealId, ...scope, title: 'Offer', status: 'open', dealType: 'upsell' })
    const input = { body: { id: dealId } }
    const snapshots = await deleteDeal.prepare!(input, ctx)
    const result = await deleteDeal.execute(input, ctx)
    expect(rows.size).toBe(0)
    const log = await deleteDeal.buildLog!({ input, result, ctx, snapshots: snapshots! })
    await deleteDeal.undo!({ ctx, input, logEntry: { commandPayload: log!.payload } })
    expect(rows.get(dealId)?.dealType).toBe('upsell')
    await deleteDeal.execute(input, ctx)
    expect(rows.size).toBe(0)
  })

  const legacySnapshot = {
    deal: { id: dealId, ...scope, title: 'Old offer', status: 'open' },
    people: [], companies: [], transitions: [],
  }

  it.each([
    { fields: {}, expected: 'current' },
    { fields: { dealType: null }, expected: null },
  ])('restores an in-place update from snapshot fields $fields', async ({ fields, expected }) => {
    const { ctx, rows } = harness({ ...legacySnapshot.deal, dealType: 'current' })
    const before = { ...legacySnapshot, deal: { ...legacySnapshot.deal, ...fields } }
    await updateDeal.undo!({ ctx, input: {}, logEntry: { snapshotBefore: before } })
    expect(rows.get(dealId)?.dealType).toBe(expected)
  })

  it.each([
    { name: 'update undo', restore: updateDeal.undo!, key: 'snapshotBefore' },
    { name: 'delete undo', restore: deleteDeal.undo!, key: 'snapshotBefore' },
    { name: 'create redo', restore: createDeal.redo!, key: 'snapshotAfter' },
  ])('$name rebuilds a legacy snapshot as untyped', async ({ restore, key }) => {
    const { ctx, rows } = harness()
    await restore({ ctx, input: {}, logEntry: { resourceId: dealId, [key]: legacySnapshot } })
    expect(rows.get(dealId)?.dealType).toBeNull()
  })

  it('restores the original token when update undo rebuilds a missing row', async () => {
    const { ctx, rows } = harness()
    const before = { ...legacySnapshot, deal: { ...legacySnapshot.deal, dealType: 'Upsell' } }
    await updateDeal.undo!({ ctx, input: {}, logEntry: { snapshotBefore: before } })
    expect(rows.get(dealId)?.dealType).toBe('Upsell')
  })
})
