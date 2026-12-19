/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { CurrencyPrecisionService } from '@open-mercato/core/modules/currencies/services/currencyPrecisionService'
import { Dictionary, DictionaryEntry } from '@open-mercato/core/modules/dictionaries/data/entities'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import * as salesEntities from '../../data/entities'
import {
  SalesDocumentCreationKey,
  SalesDocumentTag,
  SalesDocumentTagAssignment,
  SalesOrder,
  SalesOrderLine,
  SalesQuote,
} from '../../data/entities'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
import '../documents'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const createForFeatureMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../../notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: (...args: unknown[]) => createForFeatureMock(...args) }),
}))

const emitSalesEventMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock('../../events', () => ({
  emitSalesEvent: (...args: unknown[]) => emitSalesEventMock(...args),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const SALES_ENTITY_CLASSES = Object.values(salesEntities).filter(
  (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
)
const LIFECYCLE_EVENTS = new Set(['sales.order.confirmed', 'sales.order.cancelled', 'sales.order.revived', 'sales.order.deleted'])
const ORDER_ENTITY = 'sales:sales_order'

type Scope = { tenantId: string; organizationId: string }
type Statuses = Record<'draft' | 'confirmed' | 'canceled', string>
type CreateResult = { orderId?: string; quoteId?: string; duplicate?: true }
type MarkedChange = { action: string; identifiers: { id: string }; events?: { module?: string; entity?: string }; indexer?: { entityType?: string } }
type LifecycleEvent = { id: string; payload: Record<string, unknown>; options: unknown }

/**
 * SA4d against real PostgreSQL and the real command bus: the undo of an order's create or
 * quote conversion removes the order like a delete and emits `sales.order.deleted` after the
 * commit; the redo of a create restores the same order and emits what the undo of a delete
 * emits (roadmap ADR-6, availability contract §4.4). Also #13306, #13307, #13308.
 */
describeWithPostgres('sales order create / convert undo lifecycle against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM
  const marked: MarkedChange[] = []

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_create_undo_lifecycle', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sales_create_undo_lifecycle',
      user: 'postgres',
      password,
      entities: [...SALES_ENTITY_CLASSES, ActionLog, Currency, Dictionary, DictionaryEntry, CustomFieldDef, CustomFieldValue],
      pool: { min: 0, max: 8 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  beforeEach(() => {
    createForFeatureMock.mockClear()
    emitSalesEventMock.mockReset()
    emitSalesEventMock.mockResolvedValue(undefined)
    marked.length = 0
  })

  async function seed(): Promise<{ scope: Scope; statuses: Statuses; tagId: string }> {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    em.create(Currency, { ...scope, code: 'USD', name: 'US Dollar', decimalPlaces: 2, symbol: '$', isBase: true, isActive: true }, { partial: true })
    const dictionary = em.create(Dictionary, { ...scope, key: 'sales.order_status', name: 'Order status' }, { partial: true })
    const entry = (value: string) => em.create(DictionaryEntry, { ...scope, dictionary, value, normalizedValue: value, label: value }, { partial: true })
    const draft = entry('draft')
    const confirmed = entry('confirmed')
    const canceled = entry('canceled')
    em.create(CustomFieldDef, { ...scope, entityId: ORDER_ENTITY, key: 'priority', kind: 'text', isActive: true }, { partial: true })
    const tag = em.create(SalesDocumentTag, { ...scope, slug: `vip-${randomUUID()}`, label: 'VIP' }, { partial: true })
    await em.flush()
    return { scope, statuses: { draft: draft.id, confirmed: confirmed.id, canceled: canceled.id }, tagId: tag.id }
  }

  function buildCtx(scope: Scope): CommandRuntimeContext {
    const em = orm.em.fork()
    const calculation = new DefaultSalesCalculationService(null)
    const container = createContainer()
    container.register({
      em: asValue(em),
      dataEngine: asValue({
        markOrmEntityChange: (change: MarkedChange) => { marked.push(change) },
        flushOrmEntityChanges: async () => undefined,
      }),
      eventBus: asValue({ emit: async () => undefined, emitEvent: async () => undefined }),
      actionLogService: asValue(new ActionLogService(em)),
      currencyPrecisionService: asValue(new CurrencyPrecisionService(em)),
      salesCalculationService: asValue(calculation),
      salesDocumentNumberGenerator: asValue({
        generate: async ({ kind }: { kind: string }) => ({ number: `${kind.toUpperCase()}-${randomUUID()}` }),
      }),
    })
    return {
      container,
      auth: { sub: `user-${scope.organizationId}`, tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    } as CommandRuntimeContext
  }

  function lineInputs() {
    return [{ name: 'Item A', kind: 'product', currencyCode: 'USD', quantity: 3, unitPriceNet: '10', unitPriceGross: '12.30', taxRate: 23 }]
  }

  async function createOrder(bus: CommandBus, scope: Scope, input: Record<string, unknown>) {
    const { result, logEntry } = await bus.execute<Record<string, unknown>, CreateResult>('sales.orders.create', {
      input: { ...scope, currencyCode: 'USD', lines: lineInputs(), ...input },
      ctx: buildCtx(scope),
    })
    expect(result.orderId).toBeTruthy()
    expect(logEntry?.undoToken).toBeTruthy()
    return { orderId: result.orderId!, logEntry: logEntry! }
  }

  async function redo(bus: CommandBus, scope: Scope, logId: string) {
    const log = await orm.em.fork().findOneOrFail(ActionLog, { id: logId })
    return bus.execute<Record<string, unknown>, CreateResult>(log.commandId, {
      input: (log.commandPayload as { __redoInput?: Record<string, unknown> } | null)?.__redoInput ?? {},
      ctx: buildCtx(scope),
      redoLogEntry: log,
    })
  }

  function lifecycle(): LifecycleEvent[] {
    return emitSalesEventMock.mock.calls
      .map((call) => ({ id: call[0] as string, payload: call[1] as Record<string, unknown>, options: call[2] }))
      .filter((event) => LIFECYCLE_EVENTS.has(event.id))
  }

  function lifecycleIds(): string[] {
    return lifecycle().map((event) => event.id)
  }

  function resetEvents() {
    emitSalesEventMock.mockClear()
    createForFeatureMock.mockClear()
    marked.length = 0
  }

  async function orderExists(id: string) {
    return (await orm.em.fork().count(SalesOrder, { id })) === 1
  }

  function deletedEvent(scope: Scope, orderId: string, orderNumber: string) {
    return {
      id: 'sales.order.deleted',
      payload: { id: orderId, orderId, orderNumber, tenantId: scope.tenantId, organizationId: scope.organizationId },
      options: { persistent: true, tenantId: scope.tenantId, organizationId: scope.organizationId },
    }
  }

  it('a. undo of a keyed confirmed create removes it and emits one sales.order.deleted; the redo emits revived then confirmed', async () => {
    const { scope, statuses } = await seed()
    const bus = new CommandBus()
    const creationKey = `checkout:${randomUUID()}:1`
    const { orderId, logEntry } = await createOrder(bus, scope, { creationKey, statusEntryId: statuses.confirmed })
    const { orderNumber } = await orm.em.fork().findOneOrFail(SalesOrder, { id: orderId })
    expect(lifecycleIds()).toEqual(['sales.order.confirmed'])
    resetEvents()

    await bus.undo(logEntry.undoToken!, buildCtx(scope))

    expect(await orderExists(orderId)).toBe(false)
    expect(await orm.em.fork().find(SalesDocumentCreationKey, { ...scope, creationKey })).toEqual([
      expect.objectContaining({ state: 'removed', documentId: orderId }),
    ])
    expect(lifecycle()).toEqual([deletedEvent(scope, orderId, orderNumber)])
    expect(marked.filter((change) => change.action === 'deleted').map((change) => change.indexer?.entityType)).toEqual(
      expect.arrayContaining(['sales:sales_order', 'sales:sales_order_line']),
    )
    expect(marked.every((change) => change.events === undefined)).toBe(true)
    resetEvents()

    const redone = await redo(bus, scope, logEntry.id!)

    expect(redone.result.orderId).toBe(orderId)
    expect(await orderExists(orderId)).toBe(true)
    expect(await orm.em.fork().find(SalesDocumentCreationKey, { ...scope, creationKey })).toEqual([
      expect.objectContaining({ state: 'created', documentId: orderId }),
    ])
    expect(lifecycle()).toEqual([
      expect.objectContaining({ id: 'sales.order.revived', payload: expect.objectContaining({ orderId, previousStatus: null, status: 'confirmed' }) }),
      expect.objectContaining({ id: 'sales.order.confirmed', payload: expect.objectContaining({ orderId, previousStatus: null, status: 'confirmed' }) }),
    ])
  }, 60_000)

  it('b. a draft: undo emits deleted, redo emits revived only', async () => {
    const { scope, statuses } = await seed()
    const bus = new CommandBus()
    const { orderId, logEntry } = await createOrder(bus, scope, { statusEntryId: statuses.draft })
    expect(lifecycleIds()).toEqual([])

    await bus.undo(logEntry.undoToken!, buildCtx(scope))
    await redo(bus, scope, logEntry.id!)

    expect(lifecycleIds()).toEqual(['sales.order.deleted', 'sales.order.revived'])
    expect(await orderExists(orderId)).toBe(true)
  }, 60_000)

  it('c. a cancelled order: undo emits deleted, redo emits cancelled only, with a new transition id', async () => {
    const { scope, statuses } = await seed()
    const bus = new CommandBus()
    const { logEntry } = await createOrder(bus, scope, { statusEntryId: statuses.canceled })
    const [created] = lifecycle()
    expect(created.id).toBe('sales.order.cancelled')
    resetEvents()

    await bus.undo(logEntry.undoToken!, buildCtx(scope))
    await redo(bus, scope, logEntry.id!)

    expect(lifecycleIds()).toEqual(['sales.order.deleted', 'sales.order.cancelled'])
    const redoneTransitionId = lifecycle()[1].payload.transitionId
    expect(redoneTransitionId).toEqual(expect.any(String))
    expect(redoneTransitionId).not.toBe(created.payload.transitionId)
  }, 60_000)

  it('d. two undo/redo cycles alternate the events exactly, one deleted per undo', async () => {
    const { scope, statuses } = await seed()
    const bus = new CommandBus()
    const { orderId, logEntry } = await createOrder(bus, scope, { statusEntryId: statuses.confirmed })
    resetEvents()

    await bus.undo(logEntry.undoToken!, buildCtx(scope))
    const first = await redo(bus, scope, logEntry.id!)
    await bus.undo(first.logEntry!.undoToken!, buildCtx(scope))
    await redo(bus, scope, first.logEntry!.id!)

    expect(lifecycleIds()).toEqual([
      'sales.order.deleted', 'sales.order.revived', 'sales.order.confirmed',
      'sales.order.deleted', 'sales.order.revived', 'sales.order.confirmed',
    ])
    expect(await orderExists(orderId)).toBe(true)
  }, 60_000)

  it('e. a key retired after the undo refuses the redo, which restores nothing and emits nothing', async () => {
    const { scope, statuses } = await seed()
    const bus = new CommandBus()
    const creationKey = `checkout:${randomUUID()}:1`
    const { orderId, logEntry } = await createOrder(bus, scope, { creationKey, statusEntryId: statuses.confirmed })
    await bus.undo(logEntry.undoToken!, buildCtx(scope))
    await bus.execute('sales.documents.retire_creation_key', {
      input: { ...scope, creationKey, documentKind: 'order' },
      ctx: buildCtx(scope),
    })
    resetEvents()

    await expect(redo(bus, scope, logEntry.id!)).rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_retired' } })

    expect(await orderExists(orderId)).toBe(false)
    expect(lifecycleIds()).toEqual([])
    expect(createForFeatureMock).not.toHaveBeenCalled()
  }, 60_000)

  it('f. a stale undo (a line added after the create) is refused and emits nothing', async () => {
    const { scope, statuses } = await seed()
    const bus = new CommandBus()
    const { orderId, logEntry } = await createOrder(bus, scope, { statusEntryId: statuses.confirmed })
    const em = orm.em.fork()
    em.create(SalesOrderLine, {
      ...scope,
      order: em.getReference(SalesOrder, orderId),
      lineNumber: 9,
      kind: 'product',
      name: 'Added later',
      currencyCode: 'USD',
      quantity: '1',
    }, { partial: true })
    await em.flush()
    resetEvents()

    await expect(bus.undo(logEntry.undoToken!, buildCtx(scope))).rejects.toMatchObject({ status: 409 })

    expect(await orderExists(orderId)).toBe(true)
    expect(lifecycleIds()).toEqual([])
    expect(marked).toEqual([])
  }, 60_000)

  it('g. a confirmed conversion emits confirmed; its undo emits one deleted and restores the quote; its redo emits confirmed again (#13306)', async () => {
    const { scope, statuses } = await seed()
    const bus = new CommandBus()
    const { result: quoteResult } = await bus.execute<Record<string, unknown>, CreateResult>('sales.quotes.create', {
      input: { ...scope, currencyCode: 'USD', lines: lineInputs(), statusEntryId: statuses.confirmed },
      ctx: buildCtx(scope),
    })
    const quoteId = quoteResult.quoteId!
    resetEvents()

    const converted = await bus.execute<Record<string, unknown>, { orderId: string }>('sales.quotes.convert_to_order', {
      input: { quoteId },
      ctx: buildCtx(scope),
    })
    const orderId = converted.result.orderId
    const { orderNumber } = await orm.em.fork().findOneOrFail(SalesOrder, { id: orderId })
    expect(lifecycle()).toEqual([
      expect.objectContaining({ id: 'sales.order.confirmed', payload: expect.objectContaining({ orderId, previousStatus: null, status: 'confirmed' }) }),
    ])
    resetEvents()

    await bus.undo(converted.logEntry!.undoToken!, buildCtx(scope))

    expect(await orderExists(orderId)).toBe(false)
    expect(await orm.em.fork().count(SalesQuote, { id: quoteId })).toBe(1)
    expect(lifecycle()).toEqual([deletedEvent(scope, orderId, orderNumber)])
    resetEvents()

    await redo(bus, scope, converted.logEntry!.id!)

    expect(await orderExists(orderId)).toBe(true)
    expect(lifecycleIds()).toEqual(['sales.order.confirmed'])
  }, 60_000)

  it('h. an undo from another organization is refused; the order stays and nothing is emitted', async () => {
    const { scope, statuses } = await seed()
    const other = { tenantId: scope.tenantId, organizationId: randomUUID() }
    const bus = new CommandBus()
    const { orderId, logEntry } = await createOrder(bus, scope, { statusEntryId: statuses.confirmed })
    resetEvents()

    await expect(bus.undo(logEntry.undoToken!, buildCtx(other))).rejects.toBeTruthy()

    expect(await orderExists(orderId)).toBe(true)
    expect(lifecycleIds()).toEqual([])
  }, 60_000)

  it('#13307: the undo removes the tag assignments a delete removes and leaves custom field values as a delete does; the redo brings both back', async () => {
    const { scope, statuses, tagId } = await seed()
    const bus = new CommandBus()
    const { orderId, logEntry } = await createOrder(bus, scope, {
      statusEntryId: statuses.confirmed,
      tags: [tagId],
      customFields: { priority: 'high' },
    })
    const tagRows = () => orm.em.fork().find(SalesDocumentTagAssignment, { documentId: orderId, documentKind: 'order' })
    const valueRows = () => orm.em.fork().find(CustomFieldValue, { entityId: ORDER_ENTITY, recordId: orderId, fieldKey: 'priority' })
    expect(await tagRows()).toHaveLength(1)
    expect(await valueRows()).toHaveLength(1)

    await bus.undo(logEntry.undoToken!, buildCtx(scope))

    expect(await tagRows()).toEqual([])
    expect(await valueRows()).toHaveLength(1)

    await redo(bus, scope, logEntry.id!)

    expect(await tagRows()).toEqual([expect.objectContaining({ documentId: orderId })])
    expect((await valueRows()).map((row) => row.valueText)).toEqual(['high'])
  }, 60_000)

  it('#13308: create, undo, redo sends one staff notification and one sales.order.created in total', async () => {
    const { scope, statuses } = await seed()
    const bus = new CommandBus()
    const { orderId, logEntry } = await createOrder(bus, scope, { statusEntryId: statuses.confirmed })

    await bus.undo(logEntry.undoToken!, buildCtx(scope))
    await redo(bus, scope, logEntry.id!)

    const createdEvents = marked.filter((change) =>
      change.action === 'created' && change.events?.module === 'sales' && change.events?.entity === 'order' && change.identifiers.id === orderId,
    )
    expect(createdEvents).toHaveLength(1)
    expect(createForFeatureMock).toHaveBeenCalledTimes(1)
    expect(marked.filter((change) => change.action === 'created' && change.indexer?.entityType === 'sales:sales_order')).toHaveLength(2)
  }, 60_000)
})
