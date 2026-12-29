jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

import { asValue, createContainer } from 'awilix'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { CustomerEntity, CustomerPersonProfile } from '../../data/entities'
import '../people'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const id = '33333333-3333-4333-8333-333333333333'
const profileId = '44444444-4444-4444-8444-444444444444'
const createInput = { tenantId, organizationId, firstName: 'Alex', lastName: 'Lee' }
const create = commandRegistry.get('customers.people.create')!
const update = commandRegistry.get('customers.people.update')!
const remove = commandRegistry.get('customers.people.delete')!

function makeFixture() {
  const rows = new Map<unknown, object>([[Organization, { id: organizationId }]])
  const em = {
    fork: () => em,
    find: async () => [],
    findOne: async (entity: unknown) => rows.get(entity) ?? null,
    count: async () => 0,
    create: (entity: new () => object, data: object) =>
      Object.assign(new entity(), { id: entity === CustomerEntity ? id : profileId }, data),
    persist: (record: object) => rows.set(record.constructor, record),
    remove: (record: object) => rows.delete(record.constructor),
    nativeDelete: async () => 0,
    begin: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
    flush: jest.fn(),
  }
  const dataEngine = { markOrmEntityChange: jest.fn(), setCustomFields: jest.fn() }
  const ctx: CommandRuntimeContext = {
    container: createContainer().register({
      em: asValue(em),
      dataEngine: asValue(dataEngine),
      eventBus: asValue({ emitEvent: async () => undefined }),
    }),
    auth: { sub: '55555555-5555-4555-8555-555555555555', tenantId, orgId: organizationId },
    selectedOrganizationId: organizationId,
    organizationScope: null,
    organizationIds: null,
  }

  async function run(handler: CommandHandler, input: unknown) {
    const prepared = await handler.prepare?.(input, ctx)
    const result = await handler.execute(input, ctx)
    const after = await handler.captureAfter?.(input, result, ctx)
    const snapshots = { before: prepared?.before, after }
    const log = await handler.buildLog!({ input, ctx, result, snapshots })
    return { input, ctx, logEntry: { commandPayload: log?.payload }, snapshots }
  }

  return { ctx, rows, run, dataEngine }
}

describe('people relationship health', () => {
  it.each([
    { fields: {}, expected: null },
    { fields: { relationshipHealth: null }, expected: null },
    { fields: { relationshipHealth: '  WatchList  ' }, expected: 'WatchList' },
  ])('creates and replays a person with $fields', async ({ fields, expected }) => {
    const { rows, run, dataEngine } = makeFixture()
    const replay = await run(create, { ...createInput, ...fields })
    expect(replay.snapshots.after).toMatchObject({ entity: { relationshipHealth: expected } })
    expect(replay.snapshots.after).not.toHaveProperty('entity.relationshipHealthHash')
    const hash = expected === null ? null : hashForLookup(expected)
    expect(rows.get(CustomerEntity)).toMatchObject({ relationshipHealthHash: hash })
    await create.undo!(replay)
    expect(rows.has(CustomerEntity)).toBe(false)
    await create.redo!(replay)
    expect(rows.get(CustomerEntity)).toMatchObject({ id, relationshipHealth: expected, relationshipHealthHash: hash })
    expect(dataEngine.setCustomFields).not.toHaveBeenCalled()
  })

  it.each([
    { initial: null, value: '  Monitor  ', expected: 'Monitor' },
    { initial: 'healthy', value: null, expected: null },
  ])('updates, undoes and redoes health from $initial to $expected', async ({ initial, value, expected }) => {
    const { rows, ctx, run } = makeFixture()
    await create.execute({ ...createInput, relationshipHealth: initial }, ctx)
    const replay = await run(update, { id, relationshipHealth: value })
    expect(replay.snapshots.before).toMatchObject({ entity: { relationshipHealth: initial } })
    expect(replay.snapshots.after).toMatchObject({ entity: { relationshipHealth: expected } })
    expect(replay.snapshots.after).not.toHaveProperty('entity.relationshipHealthHash')
    const changed = { relationshipHealth: expected, relationshipHealthHash: expected && hashForLookup(expected) }
    expect(rows.get(CustomerEntity)).toMatchObject(changed)
    await update.undo!(replay)
    expect(rows.get(CustomerEntity)).toMatchObject({
      relationshipHealth: initial,
      relationshipHealthHash: initial && hashForLookup(initial),
    })
    await update.redo!(replay)
    expect(rows.get(CustomerEntity)).toMatchObject(changed)
  })

  it('keeps native health when only the similarly named person custom field is submitted', async () => {
    const { ctx, rows, dataEngine } = makeFixture()
    await create.execute({ ...createInput, relationshipHealth: 'healthy' }, ctx)
    await update.execute({ id, cf_relationship_health: 'at_risk' }, ctx)
    expect(rows.get(CustomerEntity)).toMatchObject({
      relationshipHealth: 'healthy',
      relationshipHealthHash: hashForLookup('healthy'),
    })
    expect(dataEngine.setCustomFields).toHaveBeenCalledWith(expect.objectContaining({
      recordId: profileId,
      values: { relationship_health: 'at_risk' },
    }))
    expect(rows.get(CustomerPersonProfile)).not.toHaveProperty('relationshipHealth')
  })

  it('restores health on a surviving row when redoing creation', async () => {
    const { rows, ctx, run } = makeFixture()
    const replay = await run(create, { ...createInput, relationshipHealth: 'monitor' })
    await update.execute({ id, relationshipHealth: null }, ctx)
    await create.redo!(replay)
    expect(rows.get(CustomerEntity)).toMatchObject({
      relationshipHealth: 'monitor',
      relationshipHealthHash: hashForLookup('monitor'),
    })
  })

  it.each([update, remove])('rebuilds health when undoing $id after the row was deleted', async (handler) => {
    const { rows, ctx, run } = makeFixture()
    await create.execute({ ...createInput, relationshipHealth: 'monitor' }, ctx)
    const replay = await run(handler, handler === update ? { id, relationshipHealth: null } : { body: { id } })
    if (handler === update) await remove.execute({ body: { id } }, ctx)
    expect(rows.has(CustomerEntity)).toBe(false)
    await handler.undo!(replay)
    expect(rows.get(CustomerEntity)).toMatchObject({
      relationshipHealth: 'monitor',
      relationshipHealthHash: hashForLookup('monitor'),
    })
  })

  it.each(['create', 'update'] as const)('audits the health written by the %s transaction, not a change committed after it', async (mode) => {
    const { rows, ctx } = makeFixture()
    if (mode === 'update') await create.execute({ ...createInput, relationshipHealth: 'healthy' }, ctx)
    const handler = mode === 'create' ? create : update
    const input = mode === 'create' ? { ...createInput, relationshipHealth: '  Monitor  ' } : { id, relationshipHealth: '  Monitor  ' }
    const result = await handler.execute(input, ctx)
    Object.assign(rows.get(CustomerEntity)!, { relationshipHealth: 'at_risk', relationshipHealthHash: hashForLookup('at_risk') })
    const after = await handler.captureAfter!(input, result, ctx)
    expect(after).toMatchObject({ entity: { relationshipHealth: 'Monitor' } })
  })

  it('audits the health an update read when it did not write health and another writer changed it later', async () => {
    const { rows, ctx } = makeFixture()
    await create.execute({ ...createInput, relationshipHealth: 'healthy' }, ctx)
    const input = { id, description: 'Updated' }
    const result = await update.execute(input, ctx)
    Object.assign(rows.get(CustomerEntity)!, { relationshipHealth: 'at_risk', relationshipHealthHash: hashForLookup('at_risk') })
    const after = await update.captureAfter!(input, result, ctx)
    expect(after).toMatchObject({ entity: { description: 'Updated', relationshipHealth: 'healthy' } })
  })

  it('preserves health when undoing an older snapshot without the field', async () => {
    const { rows, ctx } = makeFixture()
    await create.execute({ ...createInput, relationshipHealth: 'monitor' }, ctx)
    const input = { id, description: 'Updated' }
    const prepared = await update.prepare!(input, ctx)
    const before = prepared?.before as { entity: { relationshipHealth?: string | null } }
    delete before.entity.relationshipHealth
    await update.execute(input, ctx)
    await update.undo!({ input, ctx, logEntry: { commandPayload: { undo: { before } } } })
    expect(rows.get(CustomerEntity)).toMatchObject({
      description: null,
      relationshipHealth: 'monitor',
      relationshipHealthHash: hashForLookup('monitor'),
    })
  })
})
