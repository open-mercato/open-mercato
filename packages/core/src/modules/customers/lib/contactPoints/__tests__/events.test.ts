import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { beginTransactionLifetime, completeTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerLoggerExtension } from '@open-mercato/shared/lib/logger'
import { emitCustomersEvent } from '../../../events'
import { CustomerCompanyProfile, CustomerEntity, CustomerPersonProfile } from '../../../data/entities'
import { emitParentVersionSideEffects } from '../../../commands/customerEntitySideEffects'
import { emitContactPointEvents, reportContactPointSideEffectFailure } from '../events'
import type { ContactPointSnapshot } from '../types'

jest.mock('../../../events', () => ({
  ...jest.requireActual('../../../events'),
  emitCustomersEvent: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => ({ id: 'profile' })),
}))
const mockReportError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  getTelemetryRuntime: () => ({ reportError: mockReportError }),
}))

const scope = { tenantId: 'tenant', organizationId: 'org' }
const date = '2026-10-22T00:00:00.000Z'
const nextDate = '2026-10-22T00:00:00.001Z'
const live: ContactPointSnapshot = {
  id: 'point', entityId: 'parent', kind: 'email', parentKind: 'person', ...scope, isPrimary: true,
  value: 'Example@example.org', normalizedValue: 'example@example.org', normalizationState: 'valid',
  type: 'work', deliveryStatus: 'deliverable', deliveryStatusAt: date, deliverySource: 'private-source',
  createdAt: date, updatedAt: date, deletedAt: null,
}
const tombstone: ContactPointSnapshot = { ...live, updatedAt: nextDate, deletedAt: nextDate }
const mockEmit = jest.mocked(emitCustomersEvent)

beforeEach(() => jest.clearAllMocks())

describe('contact point events', () => {
  it('publishes the live-set transitions with the row ID, scope and resulting version after commit', async () => {
    const em = {} as EntityManager
    const lifetime = beginTransactionLifetime(em)
    const changes = [
      { before: null, after: live },
      { before: { ...tombstone, id: 'revived' }, after: { ...live, id: 'revived' } },
      { before: live, after: { ...live, updatedAt: nextDate, isPrimary: false } },
      { before: live, after: { ...live, deliverySource: 'another-source' } },
      { before: live, after: tombstone },
      { before: live, after: null },
      { before: tombstone, after: null },
      { before: null, after: tombstone },
      { before: tombstone, after: { ...tombstone, updatedAt: date } },
      { before: live, after: live },
    ]
    emitContactPointEvents(em, {}, changes)
    expect(mockEmit).not.toHaveBeenCalled()
    await completeTransactionLifetime(em, lifetime, 'committed')
    const expected = (action: string, id: string, updatedAt: string) => [
      `customers.contact_point.${action}`,
      { id, entityId: 'parent', kind: 'email', ...scope, updatedAt },
      { persistent: true, ...scope },
    ]
    expect(mockEmit.mock.calls).toEqual([
      expected('created', 'point', date), expected('created', 'revived', date), expected('updated', 'point', nextDate),
      expected('updated', 'point', date),
      expected('deleted', 'point', nextDate), expected('deleted', 'point', date),
    ])
  })

  it('discards rolled back and bulk-suppressed events', async () => {
    const em = {} as EntityManager
    const failed = beginTransactionLifetime(em)
    const changes = [{ before: null, after: live }]
    emitContactPointEvents(em, {}, changes)
    await completeTransactionLifetime(em, failed, 'rolled_back')
    const succeeded = beginTransactionLifetime(em)
    emitContactPointEvents(em, { bulkImport: { skipEvents: true } }, changes)
    await completeTransactionLifetime(em, succeeded, 'committed')
    expect(mockEmit).not.toHaveBeenCalled()
  })

  it('reports a failed delivery and still publishes the next row', async () => {
    const error = new TypeError(live.value)
    mockEmit.mockRejectedValueOnce(error)
    mockReportError.mockImplementationOnce(() => { throw new Error('test telemetry outage') })
    const em = {} as EntityManager
    const lifetime = beginTransactionLifetime(em)
    emitContactPointEvents(em, {}, [{ before: live, after: tombstone }, { before: null, after: live }])
    const log = jest.fn()
    const unregister = registerLoggerExtension({ emit: log })
    try {
      await completeTransactionLifetime(em, lifetime, 'committed')
    } finally {
      unregister()
    }
    expect(mockEmit).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Contact point side effect failed', fields: expect.objectContaining({ errorType: 'TypeError' }),
    }))
    expect(JSON.stringify(log.mock.calls)).not.toContain(live.value)
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockReportError).toHaveBeenCalledWith(
      new Error('[internal] customers.contact_point_side_effect_failed (TypeError)'),
      { module: 'customers', code: 'customers.contact_point_side_effect_failed' },
    )
  })
})

describe('side-effect failure reporting', () => {
  it('still reports to telemetry when the logger fails and never throws when both fail', () => {
    const unregister = registerLoggerExtension({ emit: () => { throw new Error('test logger outage') } })
    mockReportError.mockImplementationOnce(() => { throw new Error('test telemetry outage') })
    try {
      expect(() => reportContactPointSideEffectFailure(new TypeError(live.value))).not.toThrow()
      expect(() => reportContactPointSideEffectFailure(new Error(live.value))).not.toThrow()
    } finally {
      unregister()
    }
    expect(mockReportError.mock.calls.map(([error]) => (error as Error).message)).toEqual([
      '[internal] customers.contact_point_side_effect_failed (TypeError)',
      '[internal] customers.contact_point_side_effect_failed (Error)',
    ])
  })
})

describe('contact point writes that advance the parent version', () => {
  function fixture(kind: 'person' | 'company') {
    const em = {} as EntityManager
    const container = createContainer()
    const bus = { emitEvent: jest.fn(async (_event: string, _payload: unknown, _options?: unknown) => undefined) }
    container.register({ em: asValue(em), eventBus: asValue(bus), dataEngine: asValue(new DefaultDataEngine(em, container)) })
    const ctx: CommandRuntimeContext = {
      container, transactionalEm: em, auth: null, organizationIds: null, selectedOrganizationId: null,
      organizationScope: null, syncOrigin: 'sync-source',
    }
    const parent = Object.assign(new CustomerEntity(), { ...scope, id: 'parent', kind })
    return { em, ctx, bus, parent }
  }

  it.each(['person', 'company'] as const)('emits the %s profile update and indexes the profile and parent by their own IDs', async (kind) => {
    const { ctx, em, bus, parent } = fixture(kind)
    const lifetime = beginTransactionLifetime(em)
    await emitParentVersionSideEffects(ctx, parent, { undo: kind === 'company' })
    expect(bus.emitEvent).not.toHaveBeenCalled()
    await completeTransactionLifetime(em, lifetime, 'committed')
    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em, kind === 'person' ? CustomerPersonProfile : CustomerCompanyProfile, { entity: 'parent', ...scope }, { fields: ['id'] }, scope,
    )
    expect(bus.emitEvent).toHaveBeenCalledWith(`customers.${kind}.updated`, {
      id: 'profile', entityId: 'parent', ...scope, ...(kind === 'person' ? { syncOrigin: 'sync-source' } : {}),
    }, expect.objectContaining({ persistent: true, ...scope }))
    const upserts = bus.emitEvent.mock.calls.filter(([event]) => event === 'query_index.upsert_one')
    expect(upserts.map(([, payload]) => payload)).toEqual([
      expect.objectContaining({ entityType: `customers:customer_${kind}_profile`, recordId: 'profile', ...scope }),
      { entityType: 'customers:customer_entity', recordId: 'parent', ...scope, crudAction: 'updated' },
    ])
  })

  it('never sends parent events on rollback and honors bulk reindex suppression independently', async () => {
    const { ctx, em, bus, parent } = fixture('company')
    const failed = beginTransactionLifetime(em)
    await emitParentVersionSideEffects(ctx, parent)
    await completeTransactionLifetime(em, failed, 'rolled_back')
    expect(bus.emitEvent).not.toHaveBeenCalled()
    const committed = beginTransactionLifetime(em)
    await emitParentVersionSideEffects({ ...ctx, bulkImport: { skipReindex: true } }, parent)
    await completeTransactionLifetime(em, committed, 'committed')
    expect(bus.emitEvent.mock.calls.map(([event]) => event)).toEqual(['customers.company.updated'])
  })

  it('drops only the parent domain event under bulk event suppression and still indexes both records', async () => {
    const { ctx, em, bus, parent } = fixture('person')
    const lifetime = beginTransactionLifetime(em)
    await emitParentVersionSideEffects({ ...ctx, bulkImport: { skipEvents: true } }, parent)
    await completeTransactionLifetime(em, lifetime, 'committed')
    expect(bus.emitEvent.mock.calls.map(([event]) => event)).toEqual(['query_index.upsert_one', 'query_index.upsert_one'])
  })

  it('reports a failed parent event without losing either index upsert', async () => {
    const { ctx, em, bus, parent } = fixture('company')
    const error = new Error('test parent delivery failure')
    bus.emitEvent.mockRejectedValueOnce(error)
    const lifetime = beginTransactionLifetime(em)
    await emitParentVersionSideEffects(ctx, parent)
    await completeTransactionLifetime(em, lifetime, 'committed')
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), { module: 'customers', code: 'customers.contact_point_side_effect_failed' })
    expect(bus.emitEvent.mock.calls.filter(([event]) => event === 'query_index.upsert_one')).toHaveLength(2)
  })

  it('defers a data engine without isolated scopes until commit', async () => {
    const { ctx, em, parent } = fixture('company')
    const mark = jest.fn()
    const flush = jest.fn(async () => undefined)
    ctx.container.register('dataEngine', asValue({ markOrmEntityChange: mark, flushOrmEntityChanges: flush }))
    const lifetime = beginTransactionLifetime(em)
    await emitParentVersionSideEffects(ctx, parent)
    expect(mark).not.toHaveBeenCalled()
    await completeTransactionLifetime(em, lifetime, 'committed')
    expect(mark).toHaveBeenCalledWith(expect.objectContaining({ action: 'updated', identifiers: { id: 'profile', ...scope } }))
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('lets the transaction commit when a side-effect service cannot be resolved', async () => {
    const { ctx, em, parent } = fixture('company')
    const lifetime = beginTransactionLifetime(em)
    await emitParentVersionSideEffects({ ...ctx, container: createContainer() }, parent)
    await completeTransactionLifetime(em, lifetime, 'committed')
    expect(mockReportError).toHaveBeenCalledWith(expect.any(Error), { module: 'customers', code: 'customers.contact_point_side_effect_failed' })
  })
})
