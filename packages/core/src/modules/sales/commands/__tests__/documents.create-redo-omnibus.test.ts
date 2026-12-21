import { readOmnibusPresentedPrices } from '../../../catalog/lib/omnibusPresentedPrices'
import { randomUUID } from 'crypto'
import { asValue, createContainer, InjectionMode } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { transactionCommitSubscriber } from '@open-mercato/shared/lib/db/afterCommit'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands/types'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { setRecordCustomFields } from '@open-mercato/core/modules/entities/lib/helpers'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { catalogReferenceReader } from '../../../catalog/services/catalogReferenceReader'
import { CatalogProductPrice } from '../../../catalog/data/entities'
import { omnibusConfigSchema, type OmnibusBlock } from '../../../catalog/lib/omnibusTypes'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({ loadCustomFieldValues: async () => ({}) }))
jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({ setRecordCustomFields: jest.fn() }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(),
}))
const mockCreateForFeature = jest.fn()
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: mockCreateForFeature }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: TestEm, entity: unknown, where: Row) => em.find(entity, where),
  findOneWithDecryption: (em: TestEm, entity: unknown, where: Row) => em.findOne(entity, where),
}))
jest.mock('../../../catalog/lib/omnibusPresentedEntry', () => ({
  ...jest.requireActual('../../../catalog/lib/omnibusPresentedEntry'),
  resolveOmnibusPresentedEntries: async () => new Map(),
}))

type Row = Record<string, unknown>
type TestEm = {
  rows: Map<string, Row[]>;
  trace: string[];
  fork(options?: { keepTransactionContext?: boolean }): TestEm;
  getContext(): TestEm;
  getTransactionContext(): object | undefined;
  getEventManager(): { getSubscribers(): Set<typeof transactionCommitSubscriber>; registerSubscriber(subscriber: typeof transactionCommitSubscriber): void };
  create(entity: unknown, data: Row): Row;
  persist(row: Row): void;
  execute(query: string, params?: unknown[]): Promise<unknown>;
  find(entity: unknown, where?: Row): Promise<Row[]>;
  findOne(entity: unknown, where: Row): Promise<Row | null>;
  nativeUpdate(entity: unknown, where: Row, data: Row): Promise<number>;
  nativeDelete(entity: unknown, where: Row): Promise<void>;
  remove(row: Row): void;
  getReference(entity: unknown, id: string): { id: string };
  count(): Promise<number>;
  clear(): void;
  flush(): Promise<void>;
  isInTransaction(): boolean;
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  transactional(work: (tx: TestEm) => Promise<void>): Promise<void>;
}
type StoredLog = CommandUndoLogEntry & { id: string; commandId: string; undoToken: string }
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const productId = '33333333-3333-4333-8333-333333333333'
const priceId = '44444444-4444-4444-8444-444444444444'
function reference(amount: string) {
  return { amount, currencyCode: 'EUR', currencyDecimalPlaces: 2 }
}
const frozen = {
  omnibusReferenceNet: reference('100000000000000.1234567890123456789'),
  omnibusReferenceGross: reference('123000000000000.1234567890123456789'),
  omnibusPromotionAnchorAt: new Date('2026-05-01T00:00:00.000Z'),
  omnibusApplicabilityReason: 'announced_promotion',
  isPersonalized: true,
  personalizationReason: 'customer_specific_price',
}

function fixedLineIds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `00000000-0000-4000-8000-${(count - index).toString(16).padStart(12, '0')}`)
}

function legacyPayload(source: StoredLog) {
  const payload = source.commandPayload as { undo: { lineIds?: string[]; after: { lines: Row[] } } }
  delete payload.undo.lineIds
  return payload.undo
}

function lineIdentity(line: Row): Row {
  return JSON.parse(JSON.stringify(Object.fromEntries(
    ['id', 'comment', 'description', 'metadata', 'configuration', ...Object.keys(frozen)].map((key) => [key, line[key] ?? null]),
  ))) as Row
}

function permute<T>(values: T[], seed: number): T[] {
  const result = [...values]
  let state = seed
  for (let index = result.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const target = state % (index + 1)
    ;[result[index], result[target]] = [result[target], result[index]]
  }
  return result
}

function entityName(entity: unknown): string {
  return (entity as { name: string }).name
}

function makeEm(lineIds: string[] = [], transactionVisibility = false): TestEm {
  const rows = new Map<string, Row[]>()
  const trace: string[] = []
  let inTransaction = false
  let transaction: object | undefined
  let committedRows = new Map<string, Row[]>()
  const subscribers = new Set<typeof transactionCommitSubscriber>()
  let nextLineId = 0
  const matches = (row: Row, where: Row): boolean => Object.entries(where).every(([key, value]) => {
    if (key === '$or' && Array.isArray(value)) return value.some((clause: Row) => matches(row, clause))
    const current = row[key]
    if (value && typeof value === 'object' && '$in' in value) return true
    if (value && typeof value === 'object' && 'id' in value) return current === value || (current as Row | null)?.id === value.id
    return (current && typeof current === 'object' && 'id' in current ? current.id : current) === value
  })
  const em: TestEm = {
    rows, trace,
    execute: async () => {
      expect(inTransaction).toBe(true)
      trace.push('key-lock')
    },
    getContext: () => em,
    getTransactionContext: () => transaction,
    getEventManager: () => ({ getSubscribers: () => subscribers, registerSubscriber: (subscriber) => { subscribers.add(subscriber) } }),
    fork: (options = {}): TestEm => {
      if (transactionVisibility) trace.push(options.keepTransactionContext ? 'fork:transaction' : 'fork:ordinary')
      if (!transactionVisibility || !inTransaction || options.keepTransactionContext) return em
      return { ...em,
        find: async (entity, where = {}) => (committedRows.get(entityName(entity)) ?? []).filter((row) => matches(row, where)),
        findOne: async (entity, where) => (committedRows.get(entityName(entity)) ?? []).find((row) => matches(row, where)) ?? null,
      }
    },
    create: (entity: unknown, data: Row) => {
      const name = entityName(entity)
      const isDocumentLine = name === 'SalesOrderLine' || name === 'SalesQuoteLine'
      const fixedId = isDocumentLine && nextLineId < lineIds.length ? lineIds[nextLineId++] : undefined
      return {
        deletedAt: null, createdAt: new Date(), updatedAt: new Date(), ...data,
        id: fixedId ?? data.id ?? (isDocumentLine ? undefined : randomUUID()),
        __entity: name,
      }
    },
    persist: (row: Row) => {
      const name = String(row.__entity)
      const stored = rows.get(name) ?? []
      if (!stored.includes(row)) stored.push(row)
      rows.set(name, stored)
    },
    find: async (entity: unknown, where: Row = {}) => {
      if (entity === CatalogProductPrice) return [{ id: priceId, product: { id: productId }, currencyCode: 'EUR', customerId: 'buyer-1', priceKind: { id: priceId, isPromotion: true } }]
      return (rows.get(entityName(entity)) ?? []).filter((row) => matches(row, where)).sort((left, right) => Number(left.lineNumber ?? 0) - Number(right.lineNumber ?? 0))
    },
    findOne: async (entity: unknown, where: Row): Promise<Row | null> => (rows.get(entityName(entity)) ?? []).find((row) => matches(row, where)) ?? null,
    nativeUpdate: async (entity, where, data) => {
      const matched = (rows.get(entityName(entity)) ?? []).filter((row) => matches(row, where))
      for (const row of matched) Object.assign(row, data)
      return matched.length
    },
    nativeDelete: async (entity: unknown, where: Row) => { rows.set(entityName(entity), (rows.get(entityName(entity)) ?? []).filter((row) => !matches(row, where))) },
    remove: (row: Row) => { rows.set(String(row.__entity), (rows.get(String(row.__entity)) ?? []).filter((entry) => entry !== row)) },
    getReference: (_entity: unknown, id: string) => ({ id }),
    count: async () => 0,
    clear: () => undefined,
    flush: async () => {
      for (const stored of rows.values()) for (const row of stored) {
        if (row.id === undefined || row.id === null) row.id = randomUUID()
      }
      trace.push('flush')
    },
    isInTransaction: () => inTransaction,
    begin: async () => { committedRows = structuredClone(rows); transaction = {}; inTransaction = true; trace.push('begin') },
    commit: async () => {
      const completed = transaction
      transaction = undefined
      inTransaction = false
      trace.push('commit')
      for (const subscriber of subscribers) await subscriber.afterTransactionCommit?.({ transaction: completed } as never)
    },
    rollback: async () => {
      const completed = transaction
      transaction = undefined
      inTransaction = false
      if (transactionVisibility) { rows.clear(); for (const [name, values] of committedRows) rows.set(name, values) }
      trace.push('rollback')
      for (const subscriber of subscribers) await subscriber.afterTransactionRollback?.({ transaction: completed } as never)
    },
    transactional: async (work: (tx: TestEm) => Promise<void>) => { await em.begin(); try { await work(em); await em.commit() } catch (error) { await em.rollback(); throw error } },
  }
  return em
}

function registerUnits(em: TestEm) {
  const dictionary = { id: randomUUID(), organizationId, tenantId, key: 'units', deletedAt: null, isActive: true }
  em.rows.set('Dictionary', [dictionary])
  em.rows.set('DictionaryEntry', ['kg', 'pc', 'l'].map((value) => ({
    id: randomUUID(), dictionary, organizationId, tenantId, value, normalizedValue: value,
  })))
}

function harness(lineIds?: string[], transactionVisibility = false) {
  const em = makeEm(lineIds, transactionVisibility)
  const logs: StoredLog[] = []
  const pendingLogs: StoredLog[] = []
  if (transactionVisibility) {
    const commit = em.commit
    em.commit = async () => { await commit(); logs.push(...pendingLogs.splice(0)) }
    const rollback = em.rollback
    em.rollback = async () => { await rollback(); pendingLogs.length = 0 }
  }
  const log = jest.fn(async (input: StoredLog, transactionalEm?: EntityManager) => {
    if (transactionVisibility && em.isInTransaction()) expect(transactionalEm).toBe(em)
    const stored = JSON.parse(JSON.stringify({ ...input, id: randomUUID() })) as StoredLog
    ;(transactionVisibility && em.isInTransaction() ? pendingLogs : logs).push(stored)
    return stored
  })
  const actionLogService = {
    log,
    findByUndoToken: async (token: string) => logs.find((entry) => entry.undoToken === token),
    claimForUndo: jest.fn(async () => true), releaseUndoClaim: jest.fn(async () => true),
    markUndone: jest.fn(async () => undefined),
    claimForRedo: jest.fn(async () => true), releaseRedoClaim: jest.fn(async () => true),
  }
  const service = {
    readPresentedPrices: readOmnibusPresentedPrices,
    getConfig: jest.fn(async () => omnibusConfigSchema.parse({ enabled: true })),
    resolveOmnibusBlocks: jest.fn(async (): Promise<OmnibusBlock[]> => [{
      presentedPriceKindId: priceId, lookbackDays: 30, minimizationAxis: 'gross',
      promotionAnchorAt: frozen.omnibusPromotionAnchorAt.toISOString(), windowStart: null, windowEnd: null,
      coverageStartAt: null, lowestPriceNet: frozen.omnibusReferenceNet.amount, lowestPriceGross: frozen.omnibusReferenceGross.amount,
      previousPriceNet: null, previousPriceGross: null, currencyCode: 'EUR', applicable: true,
      applicabilityReason: 'announced_promotion',
    }]),
  }
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    em: asValue(em), actionLogService: asValue(actionLogService),
    dataEngine: asValue({}), eventBus: asValue({ emitEvent: jest.fn() }),
    salesCalculationService: asValue(new DefaultSalesCalculationService(null)),
    salesDocumentNumberGenerator: asValue({ generate: async () => ({ number: 'DOC-1' }) }),
    catalogOmnibusService: asValue(service),
    currencyPrecisionService: asValue({ getDecimalPlaces: async () => 2 }),
    catalogReferenceReader: asValue(catalogReferenceReader),
  })
  const ctx: CommandRuntimeContext = {
    container, auth: null, organizationScope: null, selectedOrganizationId: organizationId, organizationIds: [organizationId],
  }
  return { em, ctx, service, logs, actionLogService, bus: new CommandBus() }
}

const input = {
  tenantId, organizationId, currencyCode: 'EUR',
  lines: [
    { name: 'priced', lineNumber: 9, productId, priceId, quantity: 1, currencyCode: 'EUR', unitPriceNet: 80, unitPriceGross: 80 },
    { name: 'manual', lineNumber: 2, quantity: 1, currencyCode: 'EUR', unitPriceNet: 40, unitPriceGross: 40 },
  ],
}

describe.each(['order', 'quote'] as const)('sales %s create through command bus', (kind) => {
  const commandId = `sales.${kind}s.create`
  const lineEntity = kind === 'order' ? 'SalesOrderLine' : 'SalesQuoteLine'
  const documentEntity = kind === 'order' ? 'SalesOrder' : 'SalesQuote'
  beforeAll(async () => { await import('../documents') })
  beforeEach(() => { jest.clearAllMocks(); registerCommandInterceptors([]) })

  it('reserves a durable scoped key in the create transaction and answers retries without new writes or effects', async () => {
    const { bus, ctx, em, logs, actionLogService } = harness()
    const generator = ctx.container.resolve<{ generate(): Promise<{ number: string }> }>('salesDocumentNumberGenerator')
    const generate = jest.spyOn(generator, 'generate')
    const keyedInput = { ...input, creationKey: 'inbox-ops:accepted-action' }
    const created = await bus.execute(commandId, { input: keyedInput, ctx })
    const document = em.rows.get(documentEntity)?.[0]
    expect(document).toBeDefined()
    expect(em.rows.get('SalesDocumentCreationKey')).toEqual([expect.objectContaining({
      tenantId, organizationId, creationKey: keyedInput.creationKey, documentKind: kind,
      documentId: document?.id, state: 'created',
    })])
    expect(em.trace[0]).toBe('begin')
    expect(em.trace.at(-1)).toBe('commit')
    const persist = jest.spyOn(em, 'persist')
    const flush = jest.spyOn(em, 'flush')
    jest.clearAllMocks()

    const repeated = await bus.execute(commandId, { input: { ...keyedInput, comment: 'different payload' }, ctx })

    expect(repeated.result).toEqual({ [`${kind}Id`]: document?.id, duplicate: true })
    expect(created.result).toEqual({ [`${kind}Id`]: document?.id })
    expect(generate).not.toHaveBeenCalled()
    expect(persist).not.toHaveBeenCalled()
    expect(flush).toHaveBeenCalledTimes(1)
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
    expect((ctx.container.resolve('eventBus') as { emitEvent: jest.Mock }).emitEvent).not.toHaveBeenCalled()
    expect(actionLogService.log).not.toHaveBeenCalled()
    expect(logs).toHaveLength(1)
    expect(em.rows.get(documentEntity)).toHaveLength(1)
  })

  if (kind === 'order') it('announces an original order creation once while indexing both create and redo', async () => {
    const { bus, ctx, em, logs } = harness()
    const created = await bus.execute(commandId, { input, ctx })
    const originalId = em.rows.get(documentEntity)?.[0]?.id
    expect(mockCreateForFeature).toHaveBeenCalledTimes(1)

    await bus.undo(logs[0].undoToken, ctx)
    const redone = await bus.execute(commandId, { input, ctx, redoLogEntry: logs[0] })

    expect(redone.result).toEqual(created.result)
    expect(mockCreateForFeature).toHaveBeenCalledTimes(1)
    const createdOrders = jest.mocked(emitCrudSideEffects).mock.calls.map(([effect]) => effect)
      .filter((effect) => effect.action === 'created' && effect.identifiers.id === originalId)
    expect(createdOrders).toHaveLength(2)
    expect(createdOrders.filter((effect) => effect.events?.module === 'sales' && effect.events.entity === 'order')).toHaveLength(1)
  })

  it('keeps an undone key reserved and restores its original owner on redo', async () => {
    const { bus, ctx, em, logs } = harness()
    const generator = ctx.container.resolve<{ generate(): Promise<{ number: string }> }>('salesDocumentNumberGenerator')
    const generate = jest.spyOn(generator, 'generate')
    const keyedInput = { ...input, creationKey: 'undo-replay-key' }
    const created = await bus.execute(commandId, { input: keyedInput, ctx })
    const original = em.rows.get(documentEntity)?.[0]
    await bus.undo(logs[0].undoToken, ctx)
    expect(em.rows.get(documentEntity)).toEqual([])
    expect(em.rows.get('SalesDocumentCreationKey')).toEqual([expect.objectContaining({ documentId: original?.id, state: 'removed' })])
    await expect(bus.execute(commandId, { input: keyedInput, ctx })).rejects.toMatchObject({
      status: 409, body: { code: 'document_creation_key_retired' },
    })

    const redone = await bus.execute(commandId, { input: keyedInput, ctx, redoLogEntry: logs[0] })

    expect(redone.result).toEqual(created.result)
    expect(em.rows.get(documentEntity)).toEqual([expect.objectContaining({ id: original?.id })])
    expect(em.rows.get('SalesDocumentCreationKey')).toEqual([expect.objectContaining({ documentId: original?.id, state: 'created' })])
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('does not disclose or reuse a key in another tenant or organization', async () => {
    const { bus, ctx, em } = harness()
    const keyedInput = { ...input, creationKey: 'same-opaque-key' }
    await bus.execute(commandId, { input: keyedInput, ctx })
    const foreignScope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const foreignCtx = { ...ctx, selectedOrganizationId: foreignScope.organizationId, organizationIds: [foreignScope.organizationId] }

    const distinct = await bus.execute(commandId, { input: { ...keyedInput, ...foreignScope }, ctx: foreignCtx })

    expect(distinct.result).not.toHaveProperty('duplicate')
    const entries = em.rows.get('SalesDocumentCreationKey') ?? []
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ tenantId, organizationId, creationKey: keyedInput.creationKey })
    expect(entries[1]).toMatchObject({ ...foreignScope, creationKey: keyedInput.creationKey })
    expect(entries[0].documentId).not.toBe(entries[1].documentId)
  })

  it('refuses reuse for another document kind before allocating or writing', async () => {
    const { bus, ctx, em } = harness()
    const keyedInput = { ...input, creationKey: 'one-kind-only' }
    await bus.execute(commandId, { input: keyedInput, ctx })
    const generator = ctx.container.resolve<{ generate(): Promise<{ number: string }> }>('salesDocumentNumberGenerator')
    const generate = jest.spyOn(generator, 'generate')
    const persist = jest.spyOn(em, 'persist')
    jest.clearAllMocks()

    await expect(bus.execute(`sales.${kind === 'order' ? 'quotes' : 'orders'}.create`, { input: keyedInput, ctx }))
      .rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_conflict' } })

    expect(generate).not.toHaveBeenCalled()
    expect(persist).not.toHaveBeenCalled()
    expect(em.rows.get('SalesDocumentCreationKey')).toHaveLength(1)
  })

  it.each([undefined, null])('preserves ordinary creation without a key (%s)', async (creationKey) => {
    const { bus, ctx, em } = harness()
    const created = await bus.execute(commandId, { input: { ...input, creationKey }, ctx })
    expect(created.result).not.toHaveProperty('duplicate')
    expect(em.rows.get(documentEntity)).toHaveLength(1)
    expect(em.rows.get('SalesDocumentCreationKey')).toBeUndefined()
  })

  async function expectReplayRefused(test: ReturnType<typeof harness>, replayInput: unknown, message?: string) {
    const { bus, ctx, em, logs, service, actionLogService } = test
    const writes = (['create', 'persist', 'nativeUpdate', 'nativeDelete', 'remove', 'flush', 'begin', 'commit', 'rollback', 'transactional'] as const)
      .map((method) => jest.spyOn(em, method))
    em.trace.length = 0
    jest.clearAllMocks()
    await expect(bus.execute(commandId, { input: replayInput, ctx, redoLogEntry: logs[0] })).rejects.toMatchObject({
      status: 400, ...(message === undefined ? {} : { message }),
    })
    for (const write of writes) expect(write).not.toHaveBeenCalled()
    expect(em.rows.get(documentEntity)).toEqual([])
    expect(em.rows.get(lineEntity)).toEqual([])
    expect(em.trace).toEqual([])
    expect(service.getConfig).not.toHaveBeenCalled()
    expect(service.resolveOmnibusBlocks).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
    expect((ctx.container.resolve('eventBus') as { emitEvent: jest.Mock }).emitEvent).not.toHaveBeenCalled()
    expect(actionLogService.releaseRedoClaim).toHaveBeenCalledTimes(1)
    expect(actionLogService.log).not.toHaveBeenCalled()
    expect(logs).toHaveLength(1)
  }

  it('writes and indexes replayed line custom fields under the original snapshot ID', async () => {
    const { bus, ctx, em, logs, service } = harness()
    const createInput = { ...input, lines: [{ ...input.lines[0], customFields: { reference: 'imported' } }] }
    await bus.execute(commandId, { input: createInput, ctx })
    const [original] = em.rows.get(lineEntity) ?? []
    await bus.undo(logs[0].undoToken, ctx)
    jest.clearAllMocks()
    service.getConfig.mockResolvedValue(omnibusConfigSchema.parse({ enabled: false }))

    await bus.execute(commandId, { input: createInput, ctx, redoLogEntry: logs[0] })

    expect(em.rows.get(lineEntity)).toEqual([expect.objectContaining({ id: original.id, ...frozen })])
    expect(setRecordCustomFields).toHaveBeenCalledWith(em, expect.objectContaining({
      recordId: original.id, organizationId, tenantId, values: { reference: 'imported' },
    }))
    expect(emitCrudSideEffects).toHaveBeenCalledWith(expect.objectContaining({
      action: 'created', identifiers: { id: original.id, organizationId, tenantId },
      entity: expect.objectContaining({ omnibusReferenceGross: frozen.omnibusReferenceGross }),
    }))
  })

  it('replays exact amounts from preview logs and empty references from pre-feature logs', async () => {
    const { bus, ctx, em, logs, service } = harness()
    await bus.execute(commandId, { input, ctx })
    await bus.undo(logs[0].undoToken, ctx)
    const snapshot = legacyPayload(logs[0])
    const [priced, manual] = [...snapshot.after.lines].sort((a, b) => Number(b.lineNumber) - Number(a.lineNumber))
    priced.omnibusReferenceNet = frozen.omnibusReferenceNet.amount
    priced.omnibusReferenceGross = frozen.omnibusReferenceGross.amount
    for (const key of Object.keys(frozen)) delete manual[key]
    jest.clearAllMocks()

    await bus.execute(commandId, { input, ctx, redoLogEntry: logs[0] })
    const restored = em.rows.get(lineEntity) ?? []
    expect(restored.find((line) => line.id === priced.id)).toMatchObject(frozen)
    expect(restored.find((line) => line.id === manual.id)).toMatchObject({
      omnibusReferenceNet: null, omnibusReferenceGross: null, omnibusPromotionAnchorAt: null,
      omnibusApplicabilityReason: null, isPersonalized: null, personalizationReason: null,
    })
    expect(service.getConfig).not.toHaveBeenCalled()
  })

  it('restores a generated number without allocating another or allowing manual edits', async () => {
    const { bus, ctx, em, logs } = harness()
    const field = kind === 'order' ? 'orderNumber' : 'quoteNumber'
    const generator = ctx.container.resolve<{ generate(): Promise<{ number: string }> }>('salesDocumentNumberGenerator')
    const generate = jest.spyOn(generator, 'generate')
    await bus.execute(commandId, { input, ctx })
    await bus.undo(logs[0].undoToken, ctx)
    await expect(bus.execute(commandId, {
      input: { ...input, [field]: 'MANUAL' }, ctx, redoLogEntry: logs[0],
    })).rejects.toMatchObject({ status: 403 })
    await bus.execute(commandId, { input, ctx, redoLogEntry: logs[0] })
    expect(em.rows.get(documentEntity)?.[0]?.[field]).toBe('DOC-1')
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it.each(['disabled', 'history changed', 'legacy log'] as const)('restores original IDs and six frozen fields after undo and %s', async (change) => {
    const { em, ctx, bus, service, logs, actionLogService } = harness()
    const original = await bus.execute(commandId, { input, ctx })
    const source = logs[0]
    const captured = JSON.parse(JSON.stringify(em.rows.get(lineEntity))) as Row[]
    expect((source.commandPayload as { undo: { lineIds: string[] } }).undo.lineIds).toEqual(
      input.lines.map((line) => captured.find((stored) => stored.name === line.name)?.id),
    )
    expect(captured.find((line) => line.name === 'priced')).toMatchObject({ ...frozen, omnibusPromotionAnchorAt: frozen.omnibusPromotionAnchorAt.toISOString() })
    await bus.undo(source.undoToken, ctx)
    expect(em.rows.get(lineEntity)).toEqual([])
    expect(em.rows.get(documentEntity)).toEqual([])
    if (change === 'disabled') service.getConfig.mockResolvedValue(omnibusConfigSchema.parse({ enabled: false }))
    else service.resolveOmnibusBlocks.mockResolvedValue([{ ...(await service.resolveOmnibusBlocks())[0], lowestPriceNet: '1', lowestPriceGross: '2' }])
    if (change === 'legacy log') {
      const payload = source.commandPayload as { undo: { lineIds?: string[]; after: unknown } }
      delete payload.undo.lineIds
    }
    service.getConfig.mockClear()
    service.resolveOmnibusBlocks.mockClear()
    const redone = await bus.execute(commandId, { input, ctx, redoLogEntry: source })
    const restored = JSON.parse(JSON.stringify(em.rows.get(lineEntity))) as Row[]
    expect(restored.find((line) => line.name === 'priced')).toMatchObject({
      ...frozen, omnibusPromotionAnchorAt: frozen.omnibusPromotionAnchorAt.toISOString(),
    })
    expect(redone.result).toEqual(original.result)
    for (const line of captured) {
      expect(restored.find((entry) => entry.id === line.id)).toMatchObject(Object.fromEntries(
        ['id', 'name', 'lineNumber', ...Object.keys(frozen)].filter((key) => key in line).map((key) => [key, line[key]]),
      ))
    }
    expect(restored.find((line) => line.name === 'manual')).toMatchObject({
      omnibusReferenceNet: null, omnibusReferenceGross: null, omnibusPromotionAnchorAt: null,
      omnibusApplicabilityReason: null, isPersonalized: null, personalizationReason: null,
    })
    expect(service.getConfig).not.toHaveBeenCalled()
    expect(service.resolveOmnibusBlocks).not.toHaveBeenCalled()
    expect(actionLogService.claimForRedo).toHaveBeenCalledWith(source.id)
    expect(actionLogService.markUndone).toHaveBeenCalled()
    expect(logs).toHaveLength(2)
    const effects = jest.mocked(emitCrudSideEffects).mock.calls.map(([effect]) => effect)
    expect(effects.filter((effect) => effect.action === 'created')).toHaveLength(2)
    const deleted = effects.filter((effect) => effect.action === 'deleted')
    expect(deleted.map((effect) => effect.identifiers.id).sort()).toEqual(kind === 'order'
      ? [em.rows.get(documentEntity)?.[0]?.id, ...captured.map((line) => line.id)].sort()
      : [])
    expect(deleted.every((effect) => effect.events === undefined)).toBe(true)
    expect(em.trace).not.toContain('rollback')
    await bus.undo(logs[1].undoToken, ctx)
    expect(em.rows.get(lineEntity)).toEqual([])
  })

  it('restores the frozen line when a tag was deleted after undo', async () => {
    const { bus, ctx, em, logs, service } = harness()
    const survivingTag = { id: randomUUID(), organizationId, tenantId }
    const deletedTag = { id: randomUUID(), organizationId, tenantId }
    em.rows.set('SalesDocumentTag', [survivingTag, deletedTag])
    const taggedInput = { ...input, tags: [survivingTag.id, deletedTag.id] }
    await bus.execute(commandId, { input: taggedInput, ctx })
    const originalLines = em.rows.get(lineEntity)?.map(lineIdentity)
    await bus.undo(logs[0].undoToken, ctx)
    em.rows.set('SalesDocumentTag', [survivingTag])
    service.getConfig.mockClear()

    await bus.execute(commandId, { input: taggedInput, ctx, redoLogEntry: logs[0] })

    expect(em.rows.get(lineEntity)?.map(lineIdentity)).toEqual(originalLines)
    expect(em.rows.get('SalesDocumentTagAssignment')?.map((assignment) => assignment.tag)).toEqual([survivingTag])
    expect(service.getConfig).not.toHaveBeenCalled()
  })

  it('ignores public IDs and snapshot fields on initial create', async () => {
    const { bus, ctx, em } = harness()
    await bus.execute(commandId, { input: {
      ...input, id: priceId, lines: [{ ...input.lines[0], id: priceId, ...frozen, omnibusReferenceGross: reference('1') }],
    }, ctx })
    expect(em.rows.get(lineEntity)?.[0]).toMatchObject(frozen)
    expect(em.rows.get(lineEntity)?.[0].id).not.toBe(priceId)
    expect(em.rows.get(documentEntity)?.[0].id).not.toBe(priceId)
  })

  it('keeps empty creation snapshots empty when Omnibus becomes enabled before redo', async () => {
    const { bus, ctx, em, logs, service } = harness()
    service.getConfig.mockResolvedValue(omnibusConfigSchema.parse({ enabled: false }))
    await bus.execute(commandId, { input, ctx })
    const originalIds = em.rows.get(lineEntity)?.map((line) => line.id)
    await bus.undo(logs[0].undoToken, ctx)
    service.getConfig.mockResolvedValue(omnibusConfigSchema.parse({ enabled: true }))
    service.getConfig.mockClear()
    await bus.execute(commandId, { input, ctx, redoLogEntry: logs[0] })
    expect(em.rows.get(lineEntity)?.map((line) => line.id)).toEqual(originalIds)
    for (const line of em.rows.get(lineEntity) ?? []) {
      expect(line).toMatchObject(Object.fromEntries(Object.keys(frozen).map((key) => [key, null])))
    }
    expect(service.getConfig).not.toHaveBeenCalled()
  })

  it('replays legacy snapshots without the six optional fields', async () => {
    const { bus, ctx, em, logs, service } = harness()
    await bus.execute(commandId, { input, ctx })
    await bus.undo(logs[0].undoToken, ctx)
    const payload = logs[0].commandPayload as { undo: { lineIds?: string[]; after: { lines: Row[] } } }
    delete payload.undo.lineIds
    for (const line of payload.undo.after.lines) for (const key of Object.keys(frozen)) delete line[key]
    service.getConfig.mockClear()
    await bus.execute(commandId, { input, ctx, redoLogEntry: logs[0] })
    for (const line of em.rows.get(lineEntity) ?? []) {
      expect(line).toMatchObject(Object.fromEntries(Object.keys(frozen).map((key) => [key, null])))
    }
    expect(service.getConfig).not.toHaveBeenCalled()
  })

  it('uses private input-order IDs when snapshot display ordering has duplicate line numbers', async () => {
    const { bus, ctx, em, logs } = harness()
    const duplicateNumbers = { ...input, lines: input.lines.map((line) => ({ ...line, lineNumber: 2 })) }
    await bus.execute(commandId, { input: duplicateNumbers, ctx })
    const original = (em.rows.get(lineEntity) ?? []).map((line) => ({ id: line.id, name: line.name }))
    await bus.undo(logs[0].undoToken, ctx)
    const payload = logs[0].commandPayload as { undo: { after: { lines: Row[] } } }
    payload.undo.after.lines.reverse()
    await bus.execute(commandId, { input: duplicateNumbers, ctx, redoLogEntry: logs[0] })
    expect((em.rows.get(lineEntity) ?? []).map((line) => ({ id: line.id, name: line.name }))).toEqual(original)
  })

  it('matches legacy duplicate numbers by content and preserves each ID and all six snapshot fields', async () => {
    const { bus, ctx, em, logs } = harness()
    const duplicateNumbers = { ...input, lines: input.lines.map((line) => ({ ...line, lineNumber: 2 })) }
    await bus.execute(commandId, { input: duplicateNumbers, ctx })
    const identity = (line: Row) => Object.fromEntries(
      ['id', 'name', ...Object.keys(frozen)].map((key) => [key, line[key] ?? null]),
    )
    const original = JSON.parse(JSON.stringify((em.rows.get(lineEntity) ?? []).map(identity))) as Row[]
    await bus.undo(logs[0].undoToken, ctx)
    const payload = logs[0].commandPayload as { undo: { lineIds?: string[]; after: { lines: Row[] } } }
    delete payload.undo.lineIds
    payload.undo.after.lines.reverse()
    await bus.execute(commandId, { input: duplicateNumbers, ctx, redoLogEntry: logs[0] })
    expect(JSON.parse(JSON.stringify((em.rows.get(lineEntity) ?? []).map(identity)))).toEqual(original)
  })

  it.each([
    { unit: 'KG', storedUnit: 'kg' },
    { unit: ' kg ', storedUnit: 'kg' },
    { unit: 'QTY', storedUnit: 'pc' },
    { unit: 'kg', storedUnit: 'kg', historicalUnit: ' KG ' },
    { unit: undefined, storedUnit: null },
  ].flatMap((units) => [false, true].flatMap((reverseInput) => [false, true].map((reverseSnapshot) => ({
    ...units, reverseInput, reverseSnapshot,
  })))))('replays legacy tied units $unit with input reversed=$reverseInput and snapshot reversed=$reverseSnapshot', async ({ unit, storedUnit, historicalUnit, reverseInput, reverseSnapshot }) => {
    const { bus, ctx, em, logs, service, actionLogService } = harness(fixedLineIds(2))
    registerUnits(em)
    const lines = input.lines.map((line) => ({ ...line, lineNumber: 2, ...(unit === undefined ? {} : { quantityUnit: unit }) }))
    const replayInput = { ...input, lines: reverseInput ? [...lines].reverse() : lines }
    const created = await bus.execute(commandId, { input: { ...input, lines }, ctx })
    const identity = (line: Row) => Object.fromEntries(
      ['id', 'name', 'quantityUnit', ...Object.keys(frozen)].map((key) => [key, line[key] ?? null]),
    )
    const original = JSON.parse(JSON.stringify((em.rows.get(lineEntity) ?? []).map(identity))) as Row[]
    expect(original.map((line) => line.quantityUnit)).toEqual([storedUnit, storedUnit])
    expect(original.find((line) => line.name === 'priced')).toMatchObject({
      ...frozen, omnibusPromotionAnchorAt: frozen.omnibusPromotionAnchorAt.toISOString(),
    })
    expect(original.find((line) => line.name === 'manual')).toMatchObject(Object.fromEntries(Object.keys(frozen).map((key) => [key, null])))
    await bus.undo(logs[0].undoToken, ctx)
    expect(em.rows.get(lineEntity)).toEqual([])
    expect(em.rows.get(documentEntity)).toEqual([])
    const legacy = legacyPayload(logs[0])
    if (historicalUnit !== undefined) for (const line of legacy.after.lines) line.quantityUnit = historicalUnit
    if (reverseSnapshot) legacy.after.lines.reverse()
    service.getConfig.mockClear()
    service.resolveOmnibusBlocks.mockClear()
    const redone = await bus.execute(commandId, { input: replayInput, ctx, redoLogEntry: logs[0] })
    expect(redone.result).toEqual(created.result)
    const byName = (left: Row, right: Row) => String(left.name).localeCompare(String(right.name))
    expect(JSON.parse(JSON.stringify((em.rows.get(lineEntity) ?? []).map(identity).sort(byName)))).toEqual([...original].sort(byName))
    expect(actionLogService.claimForRedo).toHaveBeenCalledWith(logs[0].id)
    expect((logs[1].commandPayload as { undo: { lineIds: string[] } }).undo.lineIds).toEqual(
      replayInput.lines.map((line) => original.find((saved) => saved.name === line.name)?.id),
    )
    expect(service.getConfig).not.toHaveBeenCalled()
    expect(service.resolveOmnibusBlocks).not.toHaveBeenCalled()
    await bus.undo(logs[1].undoToken, ctx)
    expect(em.rows.get(lineEntity)).toEqual([])
    expect(em.rows.get(documentEntity)).toEqual([])
  })

  it('keeps an omitted legacy unit unconstrained when the saved unit is present', async () => {
    const { bus, ctx, em, logs } = harness(fixedLineIds(2))
    registerUnits(em)
    em.rows.set('CatalogProduct', [{ id: productId, organizationId, tenantId, deletedAt: null, defaultUnit: 'KG' }])
    const replayInput = { ...input, lines: input.lines.map((line) => ({ ...line, lineNumber: 2 })) }
    await bus.execute(commandId, { input: replayInput, ctx })
    const identity = (line: Row) => Object.fromEntries(
      ['id', 'name', 'quantityUnit', ...Object.keys(frozen)].map((key) => [key, line[key] ?? null]),
    )
    const expected = JSON.parse(JSON.stringify((em.rows.get(lineEntity) ?? []).map(identity))) as Row[]
    expect(expected.find((line) => line.name === 'priced')?.quantityUnit).toBe('kg')
    expect(expected.find((line) => line.name === 'manual')?.quantityUnit).toBeNull()
    await bus.undo(logs[0].undoToken, ctx)
    const legacy = legacyPayload(logs[0])
    legacy.after.lines.reverse()
    await bus.execute(commandId, { input: replayInput, ctx, redoLogEntry: logs[0] })
    expect(JSON.parse(JSON.stringify((em.rows.get(lineEntity) ?? []).map(identity)))).toEqual(expected)
  })

  it.each(['different unit', 'different frozen snapshot'] as const)('refuses legacy canonical-unit replay with a %s before any writes', async (change) => {
    const test = harness(fixedLineIds(2))
    const { bus, ctx, em, logs } = test
    registerUnits(em)
    const replayInput = {
      ...input,
      lines: [input.lines[0], input.lines[0]].map((line) => ({ ...line, lineNumber: 2, quantityUnit: 'KG' })),
    }
    await bus.execute(commandId, { input: replayInput, ctx })
    await bus.undo(logs[0].undoToken, ctx)
    const legacy = legacyPayload(logs[0])
    for (const line of legacy.after.lines) Object.assign(line, frozen, { omnibusPromotionAnchorAt: frozen.omnibusPromotionAnchorAt.toISOString() })
    if (change === 'different unit') legacy.after.lines[0].quantityUnit = 'l'
    else legacy.after.lines[0].omnibusReferenceGross = reference('124')
    await expectReplayRefused(test, replayInput, change === 'different unit'
      ? '[internal] sales document redo line unavailable'
      : '[internal] sales document redo line correspondence is ambiguous')
  })

  it.each(['absent', 'null', 'mixed', 'frozen'] as const)('replays interchangeable legacy tied lines with %s frozen fields', async (mode) => {
    const { bus, ctx, em, logs, service } = harness()
    if (mode !== 'frozen') service.getConfig.mockResolvedValue(omnibusConfigSchema.parse({ enabled: false }))
    const [block] = await service.resolveOmnibusBlocks()
    service.resolveOmnibusBlocks.mockResolvedValue([block, block])
    const duplicateNumbers = { ...input, lines: [input.lines[0], input.lines[0]].map((line) => ({ ...line, lineNumber: 2 })) }
    const original = await bus.execute(commandId, { input: duplicateNumbers, ctx })
    const originalIds = (em.rows.get(lineEntity) ?? []).map((line) => line.id).sort()
    await bus.undo(logs[0].undoToken, ctx)
    const payload = logs[0].commandPayload as { undo: { lineIds?: string[]; after: { lines: Row[] } } }
    delete payload.undo.lineIds
    for (const [index, line] of payload.undo.after.lines.entries()) {
      for (const key of Object.keys(frozen)) {
        if (mode === 'absent' || (mode === 'mixed' && index === 0)) delete line[key]
        else if (mode !== 'frozen') line[key] = null
      }
    }
    payload.undo.after.lines.reverse()
    service.getConfig.mockClear()
    service.resolveOmnibusBlocks.mockClear()
    const redone = await bus.execute(commandId, { input: duplicateNumbers, ctx, redoLogEntry: logs[0] })
    expect(redone.result).toEqual(original.result)
    expect((em.rows.get(lineEntity) ?? []).map((line) => line.id)).toEqual(originalIds)
    const expected = mode === 'frozen' ? frozen : Object.fromEntries(Object.keys(frozen).map((key) => [key, null]))
    for (const line of em.rows.get(lineEntity) ?? []) expect(line).toMatchObject(expected)
    expect(service.getConfig).not.toHaveBeenCalled()
    expect(service.resolveOmnibusBlocks).not.toHaveBeenCalled()
    await bus.undo(logs[1].undoToken, ctx)
    expect(em.rows.get(lineEntity)).toEqual([])
    expect(em.rows.get(documentEntity)).toEqual([])
  })

  it('reserves the specific legacy comment before assigning the omitted-comment input', async () => {
    const lineIds = ['ffffffff-ffff-4fff-8fff-ffffffffffff', '00000000-0000-4000-8000-000000000001']
    const { bus, ctx, em, logs, service } = harness(lineIds)
    service.getConfig.mockResolvedValue(omnibusConfigSchema.parse({ enabled: false }))
    const duplicateNumbers = {
      ...input,
      lines: [
        { ...input.lines[1], lineNumber: 2 },
        { ...input.lines[1], lineNumber: 2, comment: 'Gift wrap' },
      ],
    }
    await bus.execute(commandId, { input: duplicateNumbers, ctx })
    const identity = (line: Row) => Object.fromEntries(
      ['id', 'comment', ...Object.keys(frozen)].map((key) => [key, line[key] ?? null]),
    )
    const original = (em.rows.get(lineEntity) ?? []).map(identity)
    expect(original.map((line) => line.id)).toEqual(lineIds)
    expect(original.map((line) => line.comment)).toEqual([null, 'Gift wrap'])
    await bus.undo(logs[0].undoToken, ctx)
    const payload = logs[0].commandPayload as { undo: { lineIds?: string[]; after: { lines: Row[] } } }
    delete payload.undo.lineIds
    payload.undo.after.lines.reverse()
    await bus.execute(commandId, { input: duplicateNumbers, ctx, redoLogEntry: logs[0] })
    expect((em.rows.get(lineEntity) ?? []).map(identity)).toEqual(original)
    await bus.undo(logs[1].undoToken, ctx)
    expect(em.rows.get(lineEntity)).toEqual([])
    expect(em.rows.get(documentEntity)).toEqual([])
  })

  it.each([1, 7, 42, 9372, 20261120, 0x12345678])('matches overlapping legacy constraints in full under input/log permutation seed %s', async (seed) => {
    const test = harness(fixedLineIds(9))
    const { bus, ctx, em, logs, service } = test
    const base = input.lines[1]
    const lines = [
      { ...base, lineNumber: 2 },
      { ...base, lineNumber: 2, comment: 'Gift wrap' },
      { ...base, lineNumber: 2, comment: 'Gift wrap', description: 'Fragile' },
      { ...base, lineNumber: 7, comment: 'Gift wrap' },
      { ...base, lineNumber: 7, description: 'Fragile' },
      { ...base, lineNumber: 7, comment: 'Gift wrap', description: 'Fragile' },
      { ...base, lineNumber: 11 },
      { ...base, lineNumber: 11, metadata: { nested: { choices: [false, null, 'gift'] } } },
      { ...base, lineNumber: 11, metadata: { nested: { choices: [false, null, 'gift'] } }, configuration: { paper: ['blue', 'white'] } },
    ]
    const replayInput = { ...input, lines: permute(lines, seed) }
    await bus.execute(commandId, { input: replayInput, ctx })
    const originalIds = (em.rows.get(lineEntity) ?? []).map((line) => line.id)
    await bus.undo(logs[0].undoToken, ctx)
    const legacy = legacyPayload(logs[0])
    for (const [index, line] of legacy.after.lines.entries()) Object.assign(line, {
      ...frozen,
      omnibusReferenceNet: reference(`80.00000000000000000${index + 1}`),
      omnibusReferenceGross: reference(`90.00000000000000000${index + 1}`),
      omnibusPromotionAnchorAt: new Date(frozen.omnibusPromotionAnchorAt.getTime() + index).toISOString(),
      omnibusApplicabilityReason: `reason-${index}`,
      isPersonalized: index % 2 === 0,
      personalizationReason: index === 0 ? '' : `personal-${index}`,
    })
    const expected = legacy.after.lines.map(lineIdentity).sort((left, right) => String(left.id).localeCompare(String(right.id)))
    legacy.after.lines = permute(legacy.after.lines.reverse(), seed ^ 0xabcdef)
    service.getConfig.mockClear()
    service.resolveOmnibusBlocks.mockClear()
    await bus.execute(commandId, { input: replayInput, ctx, redoLogEntry: logs[0] })
    const restored = (em.rows.get(lineEntity) ?? []).map(lineIdentity).sort((left, right) => String(left.id).localeCompare(String(right.id)))
    expect(restored).toEqual(expected)
    expect((logs[1].commandPayload as { undo: { lineIds: string[] } }).undo.lineIds).toEqual(originalIds)
    expect(service.getConfig).not.toHaveBeenCalled()
    expect(service.resolveOmnibusBlocks).not.toHaveBeenCalled()
    await bus.undo(logs[1].undoToken, ctx)
    await bus.execute(commandId, { input: replayInput, ctx, redoLogEntry: logs[1] })
    expect((em.rows.get(lineEntity) ?? []).map(lineIdentity).sort((left, right) => String(left.id).localeCompare(String(right.id)))).toEqual(expected)
    await bus.undo(logs[2].undoToken, ctx)
    expect(em.rows.get(lineEntity)).toEqual([])
    expect(em.rows.get(documentEntity)).toEqual([])
  })

  it.each(['identical', 'reserved', 'ambiguous'] as const)('bounds a 150-line legacy %s group', async (mode) => {
    const test = harness(fixedLineIds(150))
    const { bus, ctx, em, logs, service } = test
    service.getConfig.mockResolvedValue(omnibusConfigSchema.parse({ enabled: false }))
    const replayInput = {
      ...input,
      lines: Array.from({ length: 150 }, (_, index) => ({
        ...input.lines[1], lineNumber: 2,
        ...(mode === 'reserved' && index >= 75 ? { comment: `Reserved ${index}` } : {}),
      })),
    }
    await bus.execute(commandId, { input: replayInput, ctx })
    const original = (em.rows.get(lineEntity) ?? []).map(lineIdentity)
    await bus.undo(logs[0].undoToken, ctx)
    const legacy = legacyPayload(logs[0])
    legacy.after.lines = permute(legacy.after.lines, 9372)
    if (mode === 'ambiguous') legacy.after.lines[149].isPersonalized = false
    const started = Date.now()
    if (mode === 'ambiguous') {
      await expectReplayRefused(test, replayInput)
    } else {
      await bus.execute(commandId, { input: replayInput, ctx, redoLogEntry: logs[0] })
      const restored = (em.rows.get(lineEntity) ?? []).map(lineIdentity)
      const interchangeable = original.filter((line) => line.comment === null).sort((left, right) => String(left.id).localeCompare(String(right.id)))
      expect(restored.filter((line) => line.comment === null)).toEqual(interchangeable)
      for (const line of original.filter((entry) => entry.comment !== null)) expect(restored.find((entry) => entry.id === line.id)).toEqual(line)
      expect(restored).toHaveLength(150)
      await bus.undo(logs[1].undoToken, ctx)
      expect(em.rows.get(lineEntity)).toEqual([])
    }
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it.each(['missing row ID', 'duplicate row ID', 'corrupt row ID', 'duplicate private ID', 'missing private ID', 'unknown private ID', 'corrupt private ID', 'null private IDs'] as const)('refuses %s before any replay writes', async (mode) => {
    const test = harness(fixedLineIds(2))
    const { bus, ctx, logs } = test
    await bus.execute(commandId, { input, ctx })
    await bus.undo(logs[0].undoToken, ctx)
    const payload = logs[0].commandPayload as { undo: { lineIds?: unknown; after: { lines: Row[] } } }
    if (mode.endsWith('row ID')) {
      delete payload.undo.lineIds
      if (mode === 'missing row ID') delete payload.undo.after.lines[0].id
      if (mode === 'duplicate row ID') payload.undo.after.lines[0].id = payload.undo.after.lines[1].id
      if (mode === 'corrupt row ID') payload.undo.after.lines[0].id = 'corrupt'
    } else {
      const ids = payload.undo.lineIds as string[]
      if (mode === 'duplicate private ID') ids[1] = ids[0]
      if (mode === 'missing private ID') ids.pop()
      if (mode === 'unknown private ID') ids[1] = randomUUID()
      if (mode === 'corrupt private ID') ids[1] = 'corrupt'
      if (mode === 'null private IDs') payload.undo.lineIds = null
    }
    await expectReplayRefused(test, input)
  })

  it.each([
    { field: 'kind', value: 'product', corrupt: 'service' },
    { field: 'statusEntryId', value: organizationId, corrupt: tenantId },
    { field: 'productId', value: productId, corrupt: tenantId },
    { field: 'productVariantId', value: priceId, corrupt: tenantId },
    { field: 'name', value: 'manual', corrupt: 'different' },
    { field: 'description', value: 'Fragile', corrupt: null },
    { field: 'comment', value: 'Gift wrap', corrupt: null },
    { field: 'quantityUnit', value: 'ea', corrupt: 'kg' },
    { field: 'currencyCode', value: 'EUR', corrupt: 'PLN' },
    { field: 'promotionCode', value: 'GIFT', corrupt: null },
    { field: 'customFieldSetId', value: priceId, corrupt: tenantId },
    { field: 'configuration', value: { nested: [false, null, 'gift'] }, corrupt: { nested: [false, null, 'other'] } },
    { field: 'promotionSnapshot', value: { nested: [false, null, 'gift'] }, corrupt: { nested: [false, null, 'other'] } },
    { field: 'metadata', value: { nested: [false, null, 'gift'] }, corrupt: { nested: [false, null, 'other'] } },
    { field: 'customFields', value: { nested: [false, null, 'gift'] }, corrupt: { nested: [false, null, 'other'] } },
    ...['unitPriceNet', 'unitPriceGross'].map((field) => ({
      field, value: '1.000000000000000001', corrupt: '1.000000000000000002',
    })),
    ...['quantity', 'discountPercent', 'taxRate'].map((field) => ({ field, value: '1.25', corrupt: '1.5' })),
  ])('enforces $field against every original tied row, including the last remaining row', async ({ field, value, corrupt }) => {
    const test = harness(fixedLineIds(2))
    const { bus, ctx, logs } = test
    const originalInput = { ...input, lines: [input.lines[1], input.lines[1]].map((line) => ({ ...line, lineNumber: 2 })) }
    await bus.execute(commandId, { input: originalInput, ctx })
    await bus.undo(logs[0].undoToken, ctx)
    const legacy = legacyPayload(logs[0])
    for (const line of legacy.after.lines) line[field] = value
    legacy.after.lines[1][field] = corrupt
    const replayInput = { ...originalInput, lines: originalInput.lines.map((line) => ({ ...line, [field]: value })) }
    await expectReplayRefused(test, replayInput)
  })

  it('checks structured and exact constraints even when a primitive field leaves one candidate', async () => {
    for (const field of ['metadata', 'unitPriceNet']) {
      const test = harness(fixedLineIds(2))
      const { bus, ctx, logs } = test
      const replayInput = {
        ...input,
        lines: [
          { ...input.lines[1], lineNumber: 2, comment: 'Gift wrap', metadata: { choice: [false, null] }, unitPriceNet: '40.000000000000000001' },
          { ...input.lines[1], lineNumber: 2, comment: 'Fragile', metadata: { choice: [false, null] }, unitPriceNet: '40.000000000000000001' },
        ],
      }
      await bus.execute(commandId, { input: replayInput, ctx })
      await bus.undo(logs[0].undoToken, ctx)
      const legacy = legacyPayload(logs[0])
      legacy.after.lines[0][field] = field === 'metadata' ? { choice: [null, false] } : '40.000000000000000002'
      await expectReplayRefused(test, replayInput)
    }
  })

  it.each(['equal dates', ...Object.keys(frozen)])('evaluates full alternating cycles with %s frozen payloads', async (field) => {
    const test = harness(fixedLineIds(3))
    const { bus, ctx, em, logs } = test
    const replayInput = {
      ...input,
      lines: [
        { ...input.lines[1], lineNumber: 2, comment: 'Gift wrap' },
        { ...input.lines[1], lineNumber: 2, description: 'Fragile' },
        { ...input.lines[1], lineNumber: 2, metadata: { gift: true } },
      ],
    }
    await bus.execute(commandId, { input: replayInput, ctx })
    await bus.undo(logs[0].undoToken, ctx)
    const legacy = legacyPayload(logs[0])
    legacy.after.lines[0].metadata = { gift: true }
    legacy.after.lines[1].comment = 'Gift wrap'
    legacy.after.lines[2].description = 'Fragile'
    for (const line of legacy.after.lines) Object.assign(line, frozen, { omnibusPromotionAnchorAt: frozen.omnibusPromotionAnchorAt.toISOString() })
    if (field === 'equal dates') {
      legacy.after.lines[1].omnibusPromotionAnchorAt = '2026-04-30T20:00:00.000-04:00'
      await bus.execute(commandId, { input: replayInput, ctx, redoLogEntry: logs[0] })
      for (const line of em.rows.get(lineEntity) ?? []) expect(line).toMatchObject(frozen)
      expect((em.rows.get(lineEntity) ?? []).map((line) => line.id).sort()).toEqual(fixedLineIds(3).sort())
      await bus.undo(logs[1].undoToken, ctx)
    } else {
      legacy.after.lines[2][field] = {
        omnibusReferenceNet: reference('100000000000000.1234567890123456788'),
        omnibusReferenceGross: reference('123000000000000.1234567890123456788'),
        omnibusPromotionAnchorAt: '2026-05-01T00:00:00.001Z',
        omnibusApplicabilityReason: '', isPersonalized: false, personalizationReason: '',
      }[field]
      await expectReplayRefused(test, replayInput)
    }
  })

  it('preserves the unique-position legacy bridge despite historical content normalization', async () => {
    const { bus, ctx, em, logs } = harness(fixedLineIds(2))
    await bus.execute(commandId, { input, ctx })
    const ids = (em.rows.get(lineEntity) ?? []).map((line) => line.id)
    await bus.undo(logs[0].undoToken, ctx)
    const legacy = legacyPayload(logs[0])
    for (const line of legacy.after.lines) Object.assign(line, { name: 'Historical name', metadata: { old: true }, unitPriceNet: '999' })
    await bus.execute(commandId, { input, ctx, redoLogEntry: logs[0] })
    expect((em.rows.get(lineEntity) ?? []).map((line) => line.id)).toEqual(ids)
    expect((em.rows.get(lineEntity) ?? []).map((line) => line.name)).toEqual(input.lines.map((line) => line.name))
    await bus.undo(logs[1].undoToken, ctx)
  })

  it.each(Object.keys(frozen) as Array<keyof typeof frozen>)('refuses an ambiguous legacy duplicate with differing %s before creating a document or line', async (field) => {
    const { bus, ctx, em, logs, service, actionLogService } = harness()
    const [block] = await service.resolveOmnibusBlocks()
    service.resolveOmnibusBlocks.mockResolvedValue([block, block])
    const duplicateNumbers = { ...input, lines: [input.lines[0], input.lines[0]].map((line) => ({ ...line, lineNumber: 2 })) }
    await bus.execute(commandId, { input: duplicateNumbers, ctx })
    await bus.undo(logs[0].undoToken, ctx)
    const payload = logs[0].commandPayload as { undo: { lineIds?: string[]; after: { lines: Row[] } } }
    delete payload.undo.lineIds
    payload.undo.after.lines[0][field] = {
      omnibusReferenceNet: reference('1'), omnibusReferenceGross: reference('2'), omnibusPromotionAnchorAt: '2026-06-01T00:00:00.000Z',
      omnibusApplicabilityReason: 'different', isPersonalized: false, personalizationReason: 'different',
    }[field]
    payload.undo.after.lines.reverse()
    em.trace.length = 0
    service.getConfig.mockClear()
    jest.mocked(emitCrudSideEffects).mockClear()
    await expect(bus.execute(commandId, { input: duplicateNumbers, ctx, redoLogEntry: logs[0] })).rejects.toMatchObject({ status: 400 })
    expect(em.rows.get(documentEntity)).toEqual([])
    expect(em.rows.get(lineEntity)).toEqual([])
    expect(em.trace).toEqual([])
    expect(service.getConfig).not.toHaveBeenCalled()
    expect(emitCrudSideEffects).not.toHaveBeenCalled()
    expect(actionLogService.releaseRedoClaim).toHaveBeenCalled()
    expect(logs).toHaveLength(1)
  })

  it('distinguishes legacy tied lines by exact amounts beyond Number precision', async () => {
    const { bus, ctx, em, logs } = harness()
    const exactPrices = ['80.000000000000000001', '80.000000000000000002']
    const duplicateNumbers = {
      ...input,
      lines: exactPrices.map((unitPriceNet) => ({ ...input.lines[0], lineNumber: 2, unitPriceNet })),
    }
    await bus.execute(commandId, { input: duplicateNumbers, ctx })
    const original = (em.rows.get(lineEntity) ?? []).map((line) => ({ id: line.id, unitPriceNet: line.unitPriceNet }))
    expect(original.map((line) => line.unitPriceNet)).toEqual(exactPrices)
    await bus.undo(logs[0].undoToken, ctx)
    const payload = logs[0].commandPayload as { undo: { lineIds?: string[]; after: { lines: Row[] } } }
    delete payload.undo.lineIds
    payload.undo.after.lines.reverse()
    await bus.execute(commandId, { input: duplicateNumbers, ctx, redoLogEntry: logs[0] })
    expect((em.rows.get(lineEntity) ?? []).map((line) => ({ id: line.id, unitPriceNet: line.unitPriceNet }))).toEqual(original)
  })

  it('retains the command bus replay authorization guard', async () => {
    const { bus, ctx, em, logs } = harness()
    await bus.execute(commandId, { input, ctx })
    await bus.undo(logs[0].undoToken, ctx)
    ctx.replayTransactionGuard = async () => { throw new Error('[internal] replay denied') }
    await expect(bus.execute(commandId, { input, ctx, redoLogEntry: logs[0] })).rejects.toThrow('replay denied')
    expect(em.rows.get(documentEntity)).toEqual([])
  })
})

describe.each([
  { commandId: 'sales.invoices.create', headerKey: 'invoice', idKey: 'invoiceId', numberKey: 'invoiceNumber', entity: 'SalesInvoice', lineEntity: 'SalesInvoiceLine' },
  { commandId: 'sales.credit_memos.create', headerKey: 'creditMemo', idKey: 'creditMemoId', numberKey: 'creditMemoNumber', entity: 'SalesCreditMemo', lineEntity: 'SalesCreditMemoLine' },
])('billing replay through real handlers: $commandId', ({ commandId, headerKey, idKey, numberKey, entity, lineEntity }) => {
  const billingInput = {
    tenantId, organizationId, currencyCode: 'EUR',
    issueDate: new Date('2026-03-01T00:00:00.000Z'), dueDate: new Date('2026-03-31T00:00:00.000Z'),
    subtotalNetAmount: 10, subtotalGrossAmount: 12, taxTotalAmount: 2, grandTotalNetAmount: 10, grandTotalGrossAmount: 12,
    lines: [{ name: 'Billing line', kind: 'product', quantity: 1, currencyCode: 'EUR', unitPriceNet: 10, unitPriceGross: 12, taxRate: 20, totalNetAmount: 10, totalGrossAmount: 12 }],
  }

  beforeAll(async () => { await import('../documents') })
  beforeEach(() => { jest.clearAllMocks(); registerCommandInterceptors([]) })

  async function removedDocument() {
    const test = harness()
    const generator = test.ctx.container.resolve<{ generate(): Promise<{ number: string }> }>('salesDocumentNumberGenerator')
    const generate = jest.spyOn(generator, 'generate')
    const original = await test.bus.execute<Record<string, unknown>, Record<string, string>>(commandId, { input: billingInput, ctx: test.ctx })
    const header = { ...test.em.rows.get(entity)![0] }
    expect(header.id).toBe(original.result[idKey])
    expect(header[numberKey]).toBe('DOC-1')
    expect(test.em.rows.get(lineEntity)).toHaveLength(1)
    await test.bus.undo(test.logs[0].undoToken, test.ctx)
    expect(test.em.rows.get(entity)).toEqual([])
    expect(test.em.rows.get(lineEntity)).toEqual([])
    return { ...test, original, header, generate }
  }

  it.each(['legacy payload', 'snapshot only'])('writes the original identity, number and dates without allocating on %s replay', async (format) => {
    const { bus, ctx, em, logs, original, header, generate } = await removedDocument()
    const source = JSON.parse(JSON.stringify(logs[0])) as StoredLog
    if (format === 'snapshot only') delete (source.commandPayload as Row).undo

    await expect(bus.execute(commandId, {
      input: { ...billingInput, [numberKey]: 'MANUAL' }, ctx, redoLogEntry: source,
    })).rejects.toMatchObject({ status: 403 })
    expect(em.rows.get(entity)).toEqual([])

    const redone = await bus.execute(commandId, {
      input: { ...billingInput, issueDate: new Date('2030-01-01'), dueDate: new Date('2030-02-01') },
      ctx, redoLogEntry: source,
    })
    expect(redone.result).toEqual(original.result)
    expect(em.rows.get(entity)).toHaveLength(1)
    expect(em.rows.get(entity)![0]).toMatchObject({
      id: original.result[idKey], [numberKey]: header[numberKey], tenantId, organizationId,
      issueDate: header.issueDate,
      ...(headerKey === 'invoice' ? { dueDate: header.dueDate } : {}),
    })
    expect(em.rows.get(lineEntity)).toHaveLength(1)
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('retains real ordinary creation and allocation when no snapshot is available', async () => {
    const { ctx, em, logs, original, generate } = await removedDocument()
    const handler = commandRegistry.get(commandId)
    if (!handler?.redo) throw new Error(`[internal] Missing real billing redo handler ${commandId}`)
    const result = await handler.redo({ input: billingInput, ctx, logEntry: { ...logs[0], commandPayload: {}, snapshotAfter: null } }) as Record<string, string>
    expect(result[idKey]).not.toBe(original.result[idKey])
    expect(em.rows.get(entity)![0].id).toBe(result[idKey])
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it.each(['tenant', 'organization'])('rejects actual %s access before allocation or writes', async (axis) => {
    const { ctx, em, logs, generate } = await removedDocument()
    const handler = commandRegistry.get(commandId)
    if (!handler?.redo) throw new Error(`[internal] Missing real billing redo handler ${commandId}`)
    const other = randomUUID()
    const rejectedCtx: CommandRuntimeContext = {
      ...ctx,
      auth: { sub: 'other-user', tenantId: axis === 'tenant' ? other : tenantId, orgId: axis === 'organization' ? other : organizationId },
      selectedOrganizationId: axis === 'organization' ? other : organizationId,
      organizationIds: [axis === 'organization' ? other : organizationId],
    }
    const writes = (['create', 'persist', 'nativeUpdate', 'nativeDelete', 'remove', 'flush', 'begin', 'commit', 'rollback', 'transactional'] as const)
      .map((method) => jest.spyOn(em, method))
    jest.clearAllMocks()
    await expect(handler.redo({ input: billingInput, ctx: rejectedCtx, logEntry: logs[0] })).rejects.toMatchObject({ status: 403 })
    expect(generate).not.toHaveBeenCalled()
    for (const write of writes) expect(write).not.toHaveBeenCalled()
    expect(em.rows.get(entity)).toEqual([])
    expect(em.rows.get(lineEntity)).toEqual([])
  })

  it.each(['tenantId', 'organizationId'])('rejects a corrupt persisted %s through the real replay guard', async (field) => {
    const { ctx, em, logs, generate } = await removedDocument()
    const handler = commandRegistry.get(commandId)
    if (!handler?.redo) throw new Error(`[internal] Missing real billing redo handler ${commandId}`)
    const source = JSON.parse(JSON.stringify(logs[0])) as StoredLog
    const graph = (source.commandPayload as { undo: { after: Record<string, Row> } }).undo.after
    graph[headerKey][field] = randomUUID()
    const writes = (['create', 'persist', 'nativeUpdate', 'nativeDelete', 'remove', 'flush', 'begin', 'commit', 'rollback', 'transactional'] as const)
      .map((method) => jest.spyOn(em, method))
    jest.clearAllMocks()
    await expect(handler.redo({ input: billingInput, ctx, logEntry: source })).rejects.toMatchObject({ status: 400 })
    expect(generate).not.toHaveBeenCalled()
    for (const write of writes) expect(write).not.toHaveBeenCalled()
    expect(em.rows.get(entity)).toEqual([])
    expect(em.rows.get(lineEntity)).toEqual([])
  })
})

describe.each(['order', 'quote'] as const)('caller-owned %s create through real command and data-engine boundaries', (kind) => {
  const commandId = `sales.${kind}s.create`
  const documentEntity = kind === 'order' ? 'SalesOrder' : 'SalesQuote'
  const lineEntity = kind === 'order' ? 'SalesOrderLine' : 'SalesQuoteLine'
  beforeAll(async () => { await import('../documents') })
  beforeEach(() => {
    jest.clearAllMocks()
    registerCommandInterceptors([])
    jest.mocked(emitCrudSideEffects).mockImplementation(jest.requireActual('@open-mercato/shared/lib/commands/helpers').emitCrudSideEffects)
  })
  afterEach(() => { jest.mocked(emitCrudSideEffects).mockReset(); registerCommandInterceptors([]) })

  function fixture() {
    const fixture = harness(undefined, true)
    const { ctx, em } = fixture
    const dataEngine = new DefaultDataEngine(em as unknown as EntityManager, ctx.container)
    ctx.container.register('dataEngine', asValue(dataEngine))
    const eventBus = ctx.container.resolve<{ emitEvent: jest.Mock }>('eventBus')
    eventBus.emitEvent.mockResolvedValue(undefined)
    const scopes: Array<{ complete: jest.SpyInstance; engine: DefaultDataEngine }> = []
    const createScope = dataEngine.createCommandTransactionScope.bind(dataEngine)
    jest.spyOn(dataEngine, 'createCommandTransactionScope').mockImplementation((manager, container) => {
      const scope = createScope(manager, container)
      scopes.push({ complete: jest.spyOn(scope, 'complete'), engine: scope.dataEngine as DefaultDataEngine })
      return scope
    })
    const admitted = jest.fn(async (manager: EntityManager, finalInput: unknown) => {
      expect(manager).toBe(em)
      expect(em.isInTransaction()).toBe(true)
      expect(finalInput).toEqual(expect.objectContaining({ tenantId, organizationId, externalReference: 'final intercepted input' }))
      em.trace.push('admitted')
    })
    ctx.beforeTransactionalWrite = admitted
    registerCommandInterceptors([{ moduleId: 'sales', interceptors: [{
      id: 'sales.test-final-create-input', targetCommand: commandId,
      beforeExecute: async () => ({ modifiedInput: { externalReference: 'final intercepted input' } }),
    }] }])
    const data = { ...input, creationKey: `caller-${kind}`, lines: input.lines.map((line) => ({ ...line, customFields: { label: 'scoped' } })) }
    const createdEvents = () => eventBus.emitEvent.mock.calls.filter(([name]) => name === `sales.${kind}.created`)
    const indexedIds = () => eventBus.emitEvent.mock.calls.filter(([name]) => name === 'query_index.upsert_one').map(([, payload]) => payload.recordId)
    return { ...fixture, dataEngine, eventBus, scopes, admitted, data, createdEvents, indexedIds }
  }

  describe.each(['token', 'without-token'] as const)('%s caller', (mode) => {
    it.each([['commit', true], ['rollback', true], ['bulk', true], ['commit', false], ['rollback', false], ['bulk', false]] as const)('captures the addressless graph and isolates effects until %s with key:%s', async (outcome, keyed) => {
      const { bus, ctx, em, logs, actionLogService, data, dataEngine, eventBus, scopes, admitted, createdEvents, indexedIds } = fixture()
      if (outcome === 'bulk') ctx.bulkImport = { skipEvents: true, skipReindex: true, skipNotifications: true }
      let createdId = ''
      let undoToken = ''
      const run = async () => {
        const callerCtx = { ...ctx, transactionalEm: em as unknown as EntityManager,
          ...(mode === 'token' ? { transactionLifetime: getTransactionLifetime(em as unknown as EntityManager)! } : {}),
        }
        const execution = await bus.execute<Record<string, unknown>, Record<string, string>>(commandId, { input: { ...data, creationKey: keyed ? data.creationKey : undefined }, ctx: callerCtx })
        createdId = execution.result[`${kind}Id`]
        const provisional = await actionLogService.log.mock.results[0].value as StoredLog
        undoToken = provisional.undoToken
        expect(provisional.commandPayload).toEqual(expect.objectContaining({ undo: expect.objectContaining({ after: expect.objectContaining({
          [kind]: expect.objectContaining({ id: createdId, tenantId, organizationId }),
          lines: expect.arrayContaining([expect.objectContaining({ name: 'priced' }), expect.objectContaining({ name: 'manual' })]),
        }) }) }))
        expect(em.rows.get(documentEntity)?.[0]).toEqual(expect.objectContaining({ externalReference: 'final intercepted input' }))
        expect(undoToken).toBeTruthy()
        expect(actionLogService.log.mock.calls[0][1]).toBe(em)
        expect(logs).toHaveLength(0)
        expect(createdEvents()).toHaveLength(0)
        expect(indexedIds()).toHaveLength(0)
        expect(mockCreateForFeature).not.toHaveBeenCalled()
        expect(scopes).toHaveLength(1)
        expect(scopes[0].complete).not.toHaveBeenCalled()
        if (keyed) expect(em.trace.indexOf('admitted')).toBeLessThan(em.trace.indexOf('key-lock'))
        else expect(em.trace).not.toContain('key-lock')
        expect(em.trace).toContain('fork:transaction')
        if (outcome === 'rollback') throw new Error('caller rolls back')
      }
      if (mode === 'token') {
        const execution = withAtomicFlush(em as unknown as EntityManager, [run], { transaction: true })
        if (outcome === 'rollback') await expect(execution).rejects.toThrow('caller rolls back')
        else await execution
      } else {
        await em.begin()
        if (outcome === 'rollback') { await expect(run()).rejects.toThrow('caller rolls back'); await em.rollback() }
        else { await run(); await em.commit() }
      }
      expect(admitted).toHaveBeenCalledTimes(1)
      if (outcome === 'rollback') {
        expect(em.rows.get(documentEntity) ?? []).toHaveLength(0)
        expect(em.rows.get(lineEntity) ?? []).toHaveLength(0)
        expect(logs).toHaveLength(0)
        expect(createdEvents()).toHaveLength(0)
        expect(indexedIds()).toHaveLength(0)
        expect(mockCreateForFeature).not.toHaveBeenCalled()
        for (const scope of scopes) await scope.engine.flushOrmEntityChanges()
        await dataEngine.flushOrmEntityChanges()
        expect(indexedIds()).toHaveLength(0)
        return
      }
      expect(logs).toHaveLength(1)
      expect(scopes[0].complete).toHaveBeenCalledTimes(1)
      expect(scopes[0].complete).toHaveBeenCalledWith('committed', ctx.bulkImport)
      await expect(scopes[0].complete.mock.results[0].value).resolves.toBeUndefined()
      expect(createdEvents()).toHaveLength(outcome === 'bulk' ? 0 : 1)
      const expectedIds = [createdId, ...(em.rows.get(lineEntity) ?? []).map((row) => row.id)].sort()
      expect(indexedIds().sort()).toEqual(outcome === 'bulk' ? [] : expectedIds)
      expect(mockCreateForFeature).toHaveBeenCalledTimes(outcome === 'bulk' ? 0 : 1)
      const calls = eventBus.emitEvent.mock.calls.length
      await dataEngine.flushOrmEntityChanges()
      expect(eventBus.emitEvent.mock.calls).toHaveLength(calls)
      await bus.undo(undoToken, ctx)
      expect(em.rows.get(documentEntity) ?? []).toHaveLength(0)
      expect(em.rows.get(lineEntity) ?? []).toHaveLength(0)
    })

    it.each(['commit', 'rollback'] as const)('admits a duplicate without allocating, logging or leaking another creation on %s', async (outcome) => {
      const { bus, ctx, em, logs, data, admitted, createdEvents, indexedIds, dataEngine } = fixture()
      const first = await bus.execute<Record<string, unknown>, Record<string, string>>(commandId, { input: data, ctx })
      const generate = jest.spyOn(ctx.container.resolve<{ generate(): Promise<{ number: string }> }>('salesDocumentNumberGenerator'), 'generate')
      const eventsBefore = createdEvents().length
      const indexesBefore = indexedIds().length
      admitted.mockClear()
      const run = async () => {
        const repeated = await bus.execute(commandId, { input: data, ctx: { ...ctx, transactionalEm: em as unknown as EntityManager,
          ...(mode === 'token' ? { transactionLifetime: getTransactionLifetime(em as unknown as EntityManager)! } : {}),
        } })
        expect(repeated.result).toEqual({ [`${kind}Id`]: first.result[`${kind}Id`], duplicate: true })
        if (outcome === 'rollback') throw new Error('duplicate caller rollback')
      }
      if (mode === 'token') {
        const execution = withAtomicFlush(em as unknown as EntityManager, [run], { transaction: true })
        if (outcome === 'rollback') await expect(execution).rejects.toThrow('duplicate caller rollback')
        else await execution
      } else {
        await em.begin()
        if (outcome === 'rollback') { await expect(run()).rejects.toThrow('duplicate caller rollback'); await em.rollback() }
        else { await run(); await em.commit() }
      }
      expect(admitted).toHaveBeenCalledTimes(1)
      expect(generate).not.toHaveBeenCalled()
      expect(logs).toHaveLength(1)
      await dataEngine.flushOrmEntityChanges()
      expect(createdEvents()).toHaveLength(eventsBefore)
      expect(indexedIds()).toHaveLength(indexesBefore)
    })

    it('rejects admission before locking, numbering, persistence or logging', async () => {
      const { bus, ctx, em, data, createdEvents, indexedIds, actionLogService } = fixture()
      const denied = new Error('transaction admission denied')
      const originalAdmission = ctx.beforeTransactionalWrite!
      ctx.beforeTransactionalWrite = async (manager, finalInput) => { await originalAdmission(manager, finalInput); throw denied }
      const generate = jest.spyOn(ctx.container.resolve<{ generate(): Promise<{ number: string }> }>('salesDocumentNumberGenerator'), 'generate')
      const persist = jest.spyOn(em, 'persist')
      const run = () => bus.execute(commandId, { input: data, ctx: { ...ctx, transactionalEm: em as unknown as EntityManager,
        ...(mode === 'token' ? { transactionLifetime: getTransactionLifetime(em as unknown as EntityManager)! } : {}),
      } })
      if (mode === 'token') await expect(withAtomicFlush(em as unknown as EntityManager, [async () => { await run() }], { transaction: true })).rejects.toBe(denied)
      else { await em.begin(); await expect(run()).rejects.toBe(denied); await em.rollback() }
      expect(em.trace).not.toContain('key-lock')
      expect(generate).not.toHaveBeenCalled()
      expect(persist).not.toHaveBeenCalled()
      expect(actionLogService.log).not.toHaveBeenCalled()
      expect(createdEvents()).toHaveLength(0)
      expect(indexedIds()).toHaveLength(0)
      expect(mockCreateForFeature).not.toHaveBeenCalled()
    })

    it('keeps its completion queue separate from work queued by a later command', async () => {
      const { bus, ctx, em, data, dataEngine, indexedIds, createdEvents } = fixture()
      const laterId = randomUUID()
      let createdId = ''
      const run = async () => {
        const execution = await bus.execute<Record<string, unknown>, Record<string, string>>(commandId, { input: data, ctx: {
          ...ctx, transactionalEm: em as unknown as EntityManager,
          ...(mode === 'token' ? { transactionLifetime: getTransactionLifetime(em as unknown as EntityManager)! } : {}),
        } })
        createdId = execution.result[`${kind}Id`]
        dataEngine.markOrmEntityChange({ action: 'updated', entity: { id: laterId }, identifiers: { id: laterId, tenantId, organizationId },
          indexer: { entityType: 'sales:later-command' },
        })
      }
      if (mode === 'token') await withAtomicFlush(em as unknown as EntityManager, [run], { transaction: true })
      else { await em.begin(); await run(); await em.commit() }
      const ownIds = [createdId, ...(em.rows.get(lineEntity) ?? []).map((row) => row.id)].sort()
      expect(indexedIds().sort()).toEqual(ownIds)
      expect(createdEvents()).toHaveLength(1)
      await dataEngine.flushOrmEntityChanges()
      expect(indexedIds().sort()).toEqual([...ownIds, laterId].sort())
      expect(createdEvents()).toHaveLength(1)
      await dataEngine.flushOrmEntityChanges()
      expect(indexedIds()).toHaveLength(ownIds.length + 1)
    })
  })
})
