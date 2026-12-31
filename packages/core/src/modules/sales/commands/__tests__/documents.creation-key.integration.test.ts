/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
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
import { SalesDocumentCreationKey, SalesOrder, SalesOrderLine, SalesQuote } from '../../data/entities'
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

jest.mock('../../events', () => ({
  emitSalesEvent: async () => undefined,
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const SALES_ENTITY_CLASSES = Object.values(salesEntities).filter(
  (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
)

const CONCURRENCY = 10
const TOTALS_EVENT = 'sales.document.totals.calculated'

type Scope = { tenantId: string; organizationId: string }
type Kind = 'order' | 'quote'
type CreateResult = { orderId?: string; quoteId?: string; duplicate?: true }
type RetireResult = { retired: true } | { retired: false; documentId: string }
type Hooks = {
  onTotalsCalculated?: () => Promise<void>
  beforeCalculation?: () => Promise<void>
}

function latch() {
  let open: () => void = () => undefined
  const opened = new Promise<void>((resolve) => { open = resolve })
  let reached: () => void = () => undefined
  const wasReached = new Promise<void>((resolve) => { reached = resolve })
  return {
    open,
    wasReached,
    wait: async () => {
      reached()
      await opened
    },
  }
}

async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<boolean> {
  return Promise.race([promise.then(() => true, () => true), delay(ms).then(() => false)])
}

/**
 * The opt-in document creation key against real PostgreSQL and the real command bus
 * (checkout spec §7.2 "Document creation key", §16 "Create in flight overlapping the
 * sweeper", "Document restoration vs. retirement", "Pre-existing quote with the same
 * external reference"): the ledger insert inside the document transaction is the only
 * guard, and creation, retirement and restoration serialize on the ledger row.
 */
describeWithPostgres('sales document creation key against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM
  const totalsEvents: string[] = []

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_document_creation_key', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sales_document_creation_key',
      user: 'postgres',
      password,
      entities: [...SALES_ENTITY_CLASSES, ActionLog, Currency, Dictionary, DictionaryEntry, CustomFieldDef, CustomFieldValue],
      pool: { min: 0, max: CONCURRENCY + 4 },
      driverOptions: { connectionTimeoutMillis: 10_000 },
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

  const staffNotificationEvents: Array<{ orderId?: string }> = []

  beforeEach(() => {
    createForFeatureMock.mockClear()
    totalsEvents.length = 0
    staffNotificationEvents.length = 0
  })

  function newScope(): Scope {
    return { tenantId: randomUUID(), organizationId: randomUUID() }
  }

  function buildCtx(scope: Scope, hooks: Hooks = {}): CommandRuntimeContext {
    const em = orm.em.fork()
    const calculation = new DefaultSalesCalculationService(null)
    const actorUserId = randomUUID()
    const grantedFeatures = new Set(['sales.orders.manage', 'sales.quotes.manage'])
    const allowsReplay = async (
      userId: string,
      required: readonly string[],
      checkScope?: { tenantId?: string | null; organizationId?: string | null },
    ) => (
      userId === actorUserId
      && checkScope?.tenantId === scope.tenantId
      && checkScope?.organizationId === scope.organizationId
      && required.every((feature) => grantedFeatures.has(feature))
    )
    const container = createContainer()
    container.register({
      em: asValue(em),
      dataEngine: asValue({
        markOrmEntityChange: () => undefined,
        flushOrmEntityChanges: async () => undefined,
      }),
      eventBus: asValue({
        emit: async (eventId: string, payload?: { orderId?: string }) => {
          if (eventId === 'sales.order.staff_notification.requested') {
            staffNotificationEvents.push({ orderId: payload?.orderId })
          }
        },
        emitEvent: async (eventId: string, payload: { documentId?: string }) => {
          if (eventId !== TOTALS_EVENT) return
          totalsEvents.push(payload?.documentId ?? '')
          await hooks.onTotalsCalculated?.()
        },
      }),
      actionLogService: asValue(new ActionLogService(em)),
      rbacService: asValue({
        userHasAllFeatures: allowsReplay,
        userHasAllFeaturesWithEntityManager: async (
          _em: unknown,
          userId: string,
          required: readonly string[],
          checkScope?: { tenantId?: string | null; organizationId?: string | null },
        ) => allowsReplay(userId, required, checkScope),
      }),
      currencyPrecisionService: asValue(new CurrencyPrecisionService(em)),
      salesCalculationService: asValue({
        calculateLine: calculation.calculateLine.bind(calculation),
        async calculateDocumentTotals(...args: Parameters<DefaultSalesCalculationService['calculateDocumentTotals']>) {
          await hooks.beforeCalculation?.()
          return calculation.calculateDocumentTotals(...args)
        },
      }),
      salesDocumentNumberGenerator: asValue({
        generate: async ({ kind }: { kind: string }) => ({ number: `${kind.toUpperCase()}-${randomUUID()}` }),
      }),
    })
    return {
      container,
      auth: { sub: actorUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
    } as CommandRuntimeContext
  }

  function lineInputs() {
    return [
      { name: 'Item A', kind: 'product', currencyCode: 'USD', quantity: 2, unitPriceNet: '10', unitPriceGross: '12.30', taxRate: 23 },
      { name: 'Item B', kind: 'product', currencyCode: 'USD', quantity: 1, unitPriceNet: '5', unitPriceGross: '6.15', taxRate: 23 },
    ]
  }

  function createDocument(bus: CommandBus, kind: Kind, scope: Scope, input: Record<string, unknown>, hooks: Hooks = {}) {
    return bus.execute<Record<string, unknown>, CreateResult>(kind === 'order' ? 'sales.orders.create' : 'sales.quotes.create', {
      input: { ...scope, currencyCode: 'USD', lines: lineInputs(), ...input },
      ctx: buildCtx(scope, hooks),
    })
  }

  async function retire(bus: CommandBus, scope: Scope, creationKey: string, documentKind: Kind) {
    const { result } = await bus.execute<Record<string, unknown>, RetireResult>('sales.documents.retire_creation_key', {
      input: { ...scope, creationKey, documentKind },
      ctx: buildCtx(scope),
    })
    return result
  }

  async function redo(bus: CommandBus, scope: Scope, logId: string) {
    const log = await orm.em.fork().findOneOrFail(ActionLog, { id: logId })
    return bus.execute(log.commandId, {
      input: (log.commandPayload as { __redoInput?: unknown } | null)?.__redoInput ?? {},
      ctx: buildCtx(scope),
      redoLogEntry: log,
    })
  }

  async function ledger(scope: Scope, creationKey: string) {
    return orm.em.fork().find(SalesDocumentCreationKey, { ...scope, creationKey })
  }

  async function documentExists(kind: Kind, id: string): Promise<boolean> {
    const em = orm.em.fork()
    return kind === 'order' ? (await em.count(SalesOrder, { id })) === 1 : (await em.count(SalesQuote, { id })) === 1
  }

  async function documentCount(kind: Kind, scope: Scope): Promise<number> {
    const em = orm.em.fork()
    return kind === 'order' ? em.count(SalesOrder, scope) : em.count(SalesQuote, scope)
  }

  function idOf(kind: Kind, result: CreateResult): string {
    const id = kind === 'order' ? result.orderId : result.quoteId
    expect(id).toBeTruthy()
    return id!
  }

  async function deleteDocument(bus: CommandBus, kind: Kind, scope: Scope, id: string) {
    return bus.execute(kind === 'order' ? 'sales.orders.delete' : 'sales.quotes.delete', {
      input: { body: { id } },
      ctx: buildCtx(scope),
    })
  }

  it(`creates one order from ${CONCURRENCY} parallel creates with one key and answers the rest as duplicates`, async () => {
    const scope = newScope()
    const bus = new CommandBus()
    const creationKey = `checkout:${randomUUID()}:1`

    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }, () => createDocument(bus, 'order', scope, { creationKey })),
    )

    expect(await documentCount('order', scope)).toBe(1)
    const [order] = await orm.em.fork().find(SalesOrder, scope)
    expect(new Set(results.map(({ result }) => result.orderId))).toEqual(new Set([order.id]))
    const created = results.filter(({ result }) => !result.duplicate)
    const replays = results.filter(({ result }) => result.duplicate === true)
    expect(created).toHaveLength(1)
    expect(replays).toHaveLength(CONCURRENCY - 1)
    expect(replays.every(({ logEntry }) => !logEntry)).toBe(true)
    expect(created[0].logEntry?.undoToken).toBeTruthy()
    expect(staffNotificationEvents).toEqual([{ orderId: order.id }])
    expect(createForFeatureMock).not.toHaveBeenCalled()
    expect(totalsEvents).toEqual([order.id])
    expect(await orm.em.fork().count(SalesOrderLine, { order: order.id })).toBe(2)
    expect(await ledger(scope, creationKey)).toEqual([
      expect.objectContaining({ ...scope, creationKey, documentKind: 'order', documentId: order.id, state: 'created' }),
    ])
  }, 120_000)

  describe.each(['order', 'quote'] as const)('create against retirement (%s)', (kind) => {
    it('a create paused after its ledger insert commits first; retirement waits and returns the document', async () => {
      const scope = newScope()
      const bus = new CommandBus()
      const creationKey = `checkout:${randomUUID()}:1`
      const pause = latch()

      const creating = createDocument(bus, kind, scope, { creationKey }, { onTotalsCalculated: pause.wait })
      await pause.wasReached
      const retiring = retire(bus, scope, creationKey, kind)
      expect(await settledWithin(retiring, 500)).toBe(false)
      pause.open()

      const { result } = await creating
      const documentId = idOf(kind, result)
      await expect(retiring).resolves.toEqual({ retired: false, documentId })
      expect(await documentExists(kind, documentId)).toBe(true)
      expect(await ledger(scope, creationKey)).toEqual([expect.objectContaining({ state: 'created', documentId })])
    }, 60_000)

    it('a retirement committed while a create is in flight refuses the create, which leaves nothing behind', async () => {
      const scope = newScope()
      const bus = new CommandBus()
      const creationKey = `checkout:${randomUUID()}:1`
      const pause = latch()

      const creating = createDocument(bus, kind, scope, { creationKey }, { beforeCalculation: pause.wait })
      await pause.wasReached
      await expect(retire(bus, scope, creationKey, kind)).resolves.toEqual({ retired: true })
      pause.open()

      await expect(creating).rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_retired' } })
      expect(await documentCount(kind, scope)).toBe(0)
      expect(await orm.em.fork().count(SalesOrderLine, scope)).toBe(0)
      expect(totalsEvents).toEqual([])
      expect(staffNotificationEvents).toEqual([])
      expect(createForFeatureMock).not.toHaveBeenCalled()
      expect(await ledger(scope, creationKey)).toEqual([
        expect.objectContaining({ state: 'retired', documentId: null, documentKind: kind }),
      ])
    }, 60_000)
  })

  it('undo of a keyed create removes the key for good, and redo restores the same order', async () => {
    const scope = newScope()
    const bus = new CommandBus()
    const creationKey = `checkout:${randomUUID()}:1`
    const { result, logEntry } = await createDocument(bus, 'order', scope, { creationKey })
    const orderId = idOf('order', result)

    await bus.undo(logEntry!.undoToken!, buildCtx(scope))
    expect(await documentExists('order', orderId)).toBe(false)
    expect(await ledger(scope, creationKey)).toEqual([expect.objectContaining({ state: 'removed', documentId: orderId })])
    await expect(createDocument(bus, 'order', scope, { creationKey }))
      .rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_retired' } })

    await redo(bus, scope, logEntry!.id!)
    expect(await documentExists('order', orderId)).toBe(true)
    expect(await ledger(scope, creationKey)).toEqual([expect.objectContaining({ state: 'created', documentId: orderId })])
    await expect(createDocument(bus, 'order', scope, { creationKey })).resolves.toMatchObject({
      result: { orderId, duplicate: true },
    })
  }, 60_000)

  it('a key retired after the undo keeps its document id and refuses the redo, which restores nothing', async () => {
    const scope = newScope()
    const bus = new CommandBus()
    const creationKey = `checkout:${randomUUID()}:1`
    const { result, logEntry } = await createDocument(bus, 'quote', scope, { creationKey })
    const quoteId = idOf('quote', result)

    await bus.undo(logEntry!.undoToken!, buildCtx(scope))
    await expect(retire(bus, scope, creationKey, 'quote')).resolves.toEqual({ retired: true })
    expect(await ledger(scope, creationKey)).toEqual([expect.objectContaining({ state: 'retired', documentId: quoteId })])

    await expect(redo(bus, scope, logEntry!.id!)).rejects.toMatchObject({
      status: 409,
      body: { code: 'document_creation_key_retired' },
    })
    expect(await documentExists('quote', quoteId)).toBe(false)
    expect(await ledger(scope, creationKey)).toEqual([expect.objectContaining({ state: 'retired', documentId: quoteId })])
  }, 60_000)

  describe.each(['order', 'quote'] as const)('delete and undo of delete (%s)', (kind) => {
    it('a delete removes the key and its undo restores it', async () => {
      const scope = newScope()
      const bus = new CommandBus()
      const creationKey = `checkout:${randomUUID()}:1`
      const documentId = idOf(kind, (await createDocument(bus, kind, scope, { creationKey })).result)

      const removal = await deleteDocument(bus, kind, scope, documentId)
      expect(await documentExists(kind, documentId)).toBe(false)
      expect(await ledger(scope, creationKey)).toEqual([expect.objectContaining({ state: 'removed', documentId })])

      await bus.undo(removal.logEntry!.undoToken!, buildCtx(scope))
      expect(await documentExists(kind, documentId)).toBe(true)
      expect(await ledger(scope, creationKey)).toEqual([expect.objectContaining({ state: 'created', documentId })])
      await expect(retire(bus, scope, creationKey, kind)).resolves.toEqual({ retired: false, documentId })
    }, 60_000)

    it('a key retired after the delete refuses the undo of the delete, which restores nothing', async () => {
      const scope = newScope()
      const bus = new CommandBus()
      const creationKey = `checkout:${randomUUID()}:1`
      const documentId = idOf(kind, (await createDocument(bus, kind, scope, { creationKey })).result)

      const removal = await deleteDocument(bus, kind, scope, documentId)
      await expect(retire(bus, scope, creationKey, kind)).resolves.toEqual({ retired: true })

      await expect(bus.undo(removal.logEntry!.undoToken!, buildCtx(scope))).rejects.toMatchObject({
        status: 409,
        body: { code: 'document_creation_key_retired' },
      })
      expect(await documentExists(kind, documentId)).toBe(false)
      expect(await ledger(scope, creationKey)).toEqual([expect.objectContaining({ state: 'retired', documentId })])
    }, 60_000)

    it('restoration racing retirement ends in exactly one consistent outcome', async () => {
      for (let round = 0; round < 3; round += 1) {
        const scope = newScope()
        const bus = new CommandBus()
        const creationKey = `checkout:${randomUUID()}:1`
        const documentId = idOf(kind, (await createDocument(bus, kind, scope, { creationKey })).result)
        const removal = await deleteDocument(bus, kind, scope, documentId)

        const [restoring, retiring] = await Promise.allSettled([
          bus.undo(removal.logEntry!.undoToken!, buildCtx(scope)),
          retire(bus, scope, creationKey, kind),
        ])
        expect(retiring.status).toBe('fulfilled')
        const answer = (retiring as PromiseFulfilledResult<RetireResult>).value
        const [entry] = await ledger(scope, creationKey)
        if (answer.retired) {
          expect(restoring).toMatchObject({ status: 'rejected', reason: { status: 409, body: { code: 'document_creation_key_retired' } } })
          expect(entry).toMatchObject({ state: 'retired', documentId })
          expect(await documentExists(kind, documentId)).toBe(false)
        } else {
          expect(restoring.status).toBe('fulfilled')
          expect(answer).toEqual({ retired: false, documentId })
          expect(entry).toMatchObject({ state: 'created', documentId })
          expect(await documentExists(kind, documentId)).toBe(true)
        }
      }
    }, 120_000)
  })

  it('converting a keyed quote removes its key, and undoing the conversion restores it', async () => {
    const scope = newScope()
    const bus = new CommandBus()
    const creationKey = `checkout:${randomUUID()}:1`
    const quoteId = idOf('quote', (await createDocument(bus, 'quote', scope, { creationKey })).result)

    const conversion = await bus.execute<Record<string, unknown>, { orderId: string }>('sales.quotes.convert_to_order', {
      input: { quoteId },
      ctx: buildCtx(scope),
    })
    expect(await documentExists('quote', quoteId)).toBe(false)
    expect(await documentExists('order', conversion.result.orderId)).toBe(true)
    expect(await ledger(scope, creationKey)).toEqual([
      expect.objectContaining({ state: 'removed', documentKind: 'quote', documentId: quoteId }),
    ])
    expect(await orm.em.fork().count(SalesDocumentCreationKey, { ...scope, documentKind: 'order' })).toBe(0)

    await bus.undo(conversion.logEntry!.undoToken!, buildCtx(scope))
    expect(await documentExists('quote', quoteId)).toBe(true)
    expect(await ledger(scope, creationKey)).toEqual([expect.objectContaining({ state: 'created', documentId: quoteId })])
  }, 60_000)

  it('undoing an edit of a keyed order leaves its key created', async () => {
    const scope = newScope()
    const bus = new CommandBus()
    const creationKey = `checkout:${randomUUID()}:1`
    const orderId = idOf('order', (await createDocument(bus, 'order', scope, { creationKey })).result)

    const edit = await bus.execute('sales.orders.update', {
      input: { id: orderId, comments: 'edited after create' },
      ctx: buildCtx(scope),
    })
    await bus.undo(edit.logEntry!.undoToken!, buildCtx(scope))

    expect((await orm.em.fork().findOneOrFail(SalesOrder, { id: orderId })).comments ?? null).toBeNull()
    expect(await ledger(scope, creationKey)).toEqual([expect.objectContaining({ state: 'created', documentId: orderId })])
    await expect(createDocument(bus, 'order', scope, { creationKey })).resolves.toMatchObject({
      result: { orderId, duplicate: true },
    })
  }, 60_000)

  it('refuses an order key reused for a quote and a quote key reused for an order', async () => {
    const scope = newScope()
    const bus = new CommandBus()
    const orderKey = `checkout:${randomUUID()}:1`
    const quoteKey = `checkout:${randomUUID()}:1`
    await createDocument(bus, 'order', scope, { creationKey: orderKey })
    await createDocument(bus, 'quote', scope, { creationKey: quoteKey })

    await expect(createDocument(bus, 'quote', scope, { creationKey: orderKey }))
      .rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_conflict' } })
    await expect(createDocument(bus, 'order', scope, { creationKey: quoteKey }))
      .rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_conflict' } })
    await expect(retire(bus, scope, orderKey, 'quote'))
      .rejects.toMatchObject({ status: 409, body: { code: 'document_creation_key_conflict' } })
    expect(await documentCount('order', scope)).toBe(1)
    expect(await documentCount('quote', scope)).toBe(1)
  }, 60_000)

  it('keeps one key independent per organization and per tenant', async () => {
    const scope = newScope()
    const otherOrganization = { tenantId: scope.tenantId, organizationId: randomUUID() }
    const otherTenant = { tenantId: randomUUID(), organizationId: scope.organizationId }
    const bus = new CommandBus()
    const creationKey = `checkout:${randomUUID()}:1`

    const ids = []
    for (const target of [scope, otherOrganization, otherTenant]) {
      const { result } = await createDocument(bus, 'order', target, { creationKey })
      expect(result.duplicate).toBeUndefined()
      ids.push(idOf('order', result))
    }
    expect(new Set(ids).size).toBe(3)
    await expect(retire(bus, otherOrganization, creationKey, 'order')).resolves.toEqual({ retired: false, documentId: ids[1] })
    await expect(retire(bus, otherTenant, `${creationKey}:never`, 'order')).resolves.toEqual({ retired: true })
    await expect(createDocument(bus, 'order', scope, { creationKey })).resolves.toMatchObject({
      result: { orderId: ids[0], duplicate: true },
    })
  }, 60_000)

  it('leaves unkeyed creates as before and never reuses a document planted with the key as its reference', async () => {
    const scope = newScope()
    const bus = new CommandBus()
    const reference = `checkout:${randomUUID()}:1`

    const first = idOf('order', (await createDocument(bus, 'order', scope, { externalReference: reference })).result)
    const second = idOf('order', (await createDocument(bus, 'order', scope, { externalReference: reference })).result)
    expect(first).not.toBe(second)
    const plantedQuote = idOf('quote', (await createDocument(bus, 'quote', scope, { externalReference: reference })).result)
    expect(await orm.em.fork().count(SalesDocumentCreationKey, scope)).toBe(0)

    const keyedOrder = await createDocument(bus, 'order', scope, { creationKey: reference, externalReference: reference })
    const keyedQuote = await createDocument(bus, 'quote', scope, { creationKey: `${reference}:quote`, externalReference: reference })
    expect(keyedOrder.result.duplicate).toBeUndefined()
    expect([first, second]).not.toContain(keyedOrder.result.orderId)
    expect(keyedQuote.result.duplicate).toBeUndefined()
    expect(keyedQuote.result.quoteId).not.toBe(plantedQuote)
    await expect(createDocument(bus, 'quote', scope, { creationKey: `${reference}:quote` })).resolves.toMatchObject({
      result: { quoteId: keyedQuote.result.quoteId, duplicate: true },
    })
    expect(await documentCount('order', scope)).toBe(3)
    expect(await documentCount('quote', scope)).toBe(2)
  }, 60_000)
})
