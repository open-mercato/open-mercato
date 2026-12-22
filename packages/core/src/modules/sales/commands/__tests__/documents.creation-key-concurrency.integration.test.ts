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
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { CommandBus } from '@open-mercato/shared/lib/commands/command-bus'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import * as salesEntities from '../../data/entities'
import { SalesDocumentCreationKey, SalesOrder, SalesQuote } from '../../data/entities'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
import { SalesDocumentNumberGenerator } from '../../services/salesDocumentNumberGenerator'
import '../documents'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
const mockCreateForFeature = jest.fn(async () => undefined)
jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: () => ({ createForFeature: mockCreateForFeature }),
}))
jest.mock('../../events', () => ({ emitSalesEvent: async () => undefined }))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const entityClasses = Object.values(salesEntities).filter(
  (value): value is new (...args: unknown[]) => unknown => typeof value === 'function',
)
type Scope = { tenantId: string; organizationId: string }
type Kind = 'order' | 'quote'
type Result = { orderId?: string; quoteId?: string; duplicate?: true }
type Change = { action: string; identifiers: { id: string }; events?: { entity?: string } }

function latch() {
  let open: () => void = () => undefined
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { open, wait }
}

describeWithPostgres('scoped document key arbitration before numbering against PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM
  const marked: Change[] = []

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'sales_key_arbitration', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(), port: postgres.getMappedPort(5432), dbName: 'sales_key_arbitration', user: 'postgres', password,
      entities: [...entityClasses, ActionLog, Currency, Dictionary, DictionaryEntry, Organization, Tenant, CustomFieldDef, CustomFieldValue],
      pool: { min: 0, max: 6 },
      driverOptions: { connectionTimeoutMillis: 10_000 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try { await orm?.close(true) } finally { await postgres?.stop() }
  }, 30_000)

  beforeEach(() => { marked.length = 0; mockCreateForFeature.mockClear() })

  async function seed(): Promise<Scope> {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const tenant = em.create(Tenant, { id: scope.tenantId, name: 'Key arbitration tenant' }, { partial: true })
    em.create(Organization, { id: scope.organizationId, tenant, name: 'Key arbitration organization' }, { partial: true })
    em.create(Currency, { ...scope, code: 'USD', name: 'US Dollar', decimalPlaces: 2, symbol: '$', isBase: true, isActive: true }, { partial: true })
    await em.flush()
    return scope
  }

  function context(scope: Scope, generator: SalesDocumentNumberGenerator, beforeCalculation?: () => Promise<void>, realDataEngine = false): CommandRuntimeContext {
    const em = orm.em.fork()
    const calculation = new DefaultSalesCalculationService(null)
    const container = createContainer()
    container.register({
      em: asValue(em),
      dataEngine: asValue(realDataEngine ? new DefaultDataEngine(em, container) : { markOrmEntityChange: (change: Change) => { marked.push(change) }, flushOrmEntityChanges: async () => undefined }),
      eventBus: asValue({ emit: async () => undefined, emitEvent: async () => undefined }),
      actionLogService: asValue(new ActionLogService(em)),
      currencyPrecisionService: asValue(new CurrencyPrecisionService(em)),
      salesCalculationService: asValue({
        calculateLine: calculation.calculateLine.bind(calculation),
        async calculateDocumentTotals(...args: Parameters<DefaultSalesCalculationService['calculateDocumentTotals']>) {
          await beforeCalculation?.()
          return calculation.calculateDocumentTotals(...args)
        },
      }),
      salesDocumentNumberGenerator: asValue(generator),
      rbacService: asValue({ userHasAllFeatures: async () => true }),
    })
    return {
      container, auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null, selectedOrganizationId: scope.organizationId, organizationIds: [scope.organizationId],
    } as CommandRuntimeContext
  }

  function create(bus: CommandBus, kind: Kind, scope: Scope, ctx: CommandRuntimeContext, input: Record<string, unknown>) {
    return bus.execute<Record<string, unknown>, Result>(`sales.${kind}s.create`, {
      input: { ...scope, currencyCode: 'USD', lines: [{ name: 'Item', currencyCode: 'USD', quantity: 1, unitPriceNet: '10', unitPriceGross: '10', taxRate: 0 }], ...input }, ctx,
    })
  }

  async function waitForBlockedContender(): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const rows = await orm.em.fork().execute<{ waiting: boolean }[]>(
        "select exists (select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state = 'active' and wait_event_type = 'Lock') as waiting",
      )
      if (rows[0]?.waiting) return
      await delay(25)
    }
    throw new Error('[internal] Same-key contender did not wait for a real database lock')
  }

  describe.each(['order', 'quote'] as const)('%s', (kind) => {
    const document = kind === 'order' ? SalesOrder : SalesQuote
    const resultId = (result: Result) => kind === 'order' ? result.orderId : result.quoteId

    it.each(['explicit', 'automatic'] as const)('concurrent same-key %s creation commits one header and consumes at most one real sequence value', async (mode) => {
      const scope = await seed()
      const generator = new SalesDocumentNumberGenerator(orm.em.fork())
      await generator.setNextSequence(kind, scope, 41)
      const generate = jest.spyOn(generator, 'generate')
      const entered = latch()
      const release = latch()
      const bus = new CommandBus()
      const data = { creationKey: `inbox-ops:${randomUUID()}`, ...(mode === 'explicit' ? { [`${kind}Number`]: 'SAME-EXPLICIT-41' } : {}) }
      const first = create(bus, kind, scope, context(scope, generator, async () => { entered.open(); await release.wait }), data)
      let second: ReturnType<typeof create> | undefined
      let failure: unknown
      try {
        await Promise.race([entered.wait, first.then(() => { throw new Error('[internal] Leader finished before the concurrency barrier') })])
        second = create(bus, kind, scope, context(scope, generator), data)
        second.catch(() => undefined)
        await waitForBlockedContender()
      } catch (error) {
        failure = error
      } finally {
        release.open()
        if (failure) await Promise.allSettled(second ? [first, second] : [first])
      }
      if (failure) throw failure
      const answers = await Promise.all([first, second!])
      const ids = answers.map((answer) => resultId(answer.result))
      expect(ids[0]).toBeTruthy()
      expect(new Set(ids).size).toBe(1)
      expect(answers.filter((answer) => answer.result.duplicate)).toHaveLength(1)
      expect(await orm.em.fork().count(document, scope)).toBe(1)
      expect(await orm.em.fork().find(SalesDocumentCreationKey, { ...scope, creationKey: data.creationKey })).toEqual([
        expect.objectContaining({ state: 'created', documentKind: kind, documentId: ids[0] }),
      ])
      expect(generate).toHaveBeenCalledTimes(mode === 'automatic' ? 1 : 0)
      expect((await generator.peekSequences(scope))[kind]).toBe(mode === 'automatic' ? 42 : 41)
      expect(marked.filter((change) => change.action === 'created' && change.identifiers.id === ids[0] && change.events?.entity === kind)).toHaveLength(1)
      expect(mockCreateForFeature).toHaveBeenCalledTimes(1)
      expect(await orm.em.fork().count(ActionLog, { ...scope, commandId: `sales.${kind}s.create` })).toBe(1)
    }, 60_000)

    it('does not turn a different-key explicit-number collision into a duplicate and rolls back its claim', async () => {
      const scope = await seed()
      const generator = new SalesDocumentNumberGenerator(orm.em.fork())
      const generate = jest.spyOn(generator, 'generate')
      const bus = new CommandBus()
      const firstKey = randomUUID()
      const rejectedKey = randomUUID()
      const number = { [`${kind}Number`]: 'EXISTING-NUMBER' }
      await create(bus, kind, scope, context(scope, generator), { creationKey: firstKey, ...number })
      await expect(create(bus, kind, scope, context(scope, generator), { creationKey: rejectedKey, ...number }))
        .rejects.toMatchObject({ code: '23505', constraint: kind === 'order' ? 'sales_orders_number_unique' : 'sales_quotes_number_unique' })
      expect(await orm.em.fork().count(document, scope)).toBe(1)
      expect(await orm.em.fork().count(SalesDocumentCreationKey, { ...scope, creationKey: rejectedKey })).toBe(0)
      expect(await orm.em.fork().count(SalesDocumentCreationKey, { ...scope, creationKey: firstKey, state: 'created' })).toBe(1)
      expect(generate).not.toHaveBeenCalled()
      expect(mockCreateForFeature).toHaveBeenCalledTimes(1)
    }, 60_000)

    describe.each(['token', 'without-token'] as const)('caller-owned %s transaction', (mode) => {
      it.each(['commit', 'rollback', 'bulk'] as const)('retains the addressless undo graph and publishes real queued work only on %s', async (outcome) => {
        const scope = await seed()
        const generator = new SalesDocumentNumberGenerator(orm.em.fork())
        const ctx = context(scope, generator, undefined, true)
        const em = ctx.container.resolve<EntityManager>('em')
        const dataEngine = ctx.container.resolve<DefaultDataEngine>('dataEngine')
        const events: Array<{ name: string; payload: Record<string, unknown> }> = []
        ctx.container.register('eventBus', asValue({ emit: async () => undefined, emitEvent: async (name: string, payload: Record<string, unknown>) => {
          events.push({ name, payload })
        } }))
        const bus = new CommandBus()
        const creationKey = `caller:${randomUUID()}`
        const admitted = jest.fn(async (manager: EntityManager, finalInput: unknown) => {
          expect(manager).toBe(em)
          expect(manager.isInTransaction()).toBe(true)
          expect(finalInput).toEqual(expect.objectContaining({ ...scope, creationKey }))
        })
        ctx.beforeTransactionalWrite = admitted
        if (outcome === 'bulk') ctx.bulkImport = { skipEvents: true, skipReindex: true, skipNotifications: true }
        let documentId: string | undefined
        let undoToken: string | null = null
        const run = async () => {
          const answer = await create(bus, kind, scope, { ...ctx, transactionalEm: em,
            ...(mode === 'token' ? { transactionLifetime: getTransactionLifetime(em)! } : {}),
          }, { creationKey })
          documentId = resultId(answer.result)
          undoToken = answer.logEntry?.undoToken ?? null
          expect(undoToken).toBeTruthy()
          expect(answer.logEntry?.snapshotAfter).toEqual(expect.objectContaining({
            [kind]: expect.objectContaining({ id: documentId, ...scope }),
            lines: [expect.objectContaining({ name: 'Item' })],
          }))
          expect(answer.logEntry?.commandPayload).toEqual(expect.objectContaining({ undo: expect.objectContaining({ after: answer.logEntry?.snapshotAfter }) }))
          expect(await orm.em.fork().count(document, { ...scope, id: documentId })).toBe(0)
          expect(await orm.em.fork().count(ActionLog, { ...scope, commandId: `sales.${kind}s.create` })).toBe(0)
          expect(events.filter((event) => event.name === `sales.${kind}.created` || event.name === 'query_index.upsert_one')).toHaveLength(0)
          expect(mockCreateForFeature).not.toHaveBeenCalled()
          if (outcome === 'rollback') throw new Error('caller rollback')
        }
        try {
          if (mode === 'token') {
            const execution = withAtomicFlush(em, [run], { transaction: true })
            if (outcome === 'rollback') await expect(execution).rejects.toThrow('caller rollback')
            else await execution
          } else {
            await em.begin()
            if (outcome === 'rollback') { await expect(run()).rejects.toThrow('caller rollback'); await em.rollback() }
            else { await run(); await em.commit() }
          }
        } finally {
          if (em.isInTransaction()) await em.rollback()
        }
        expect(admitted).toHaveBeenCalledTimes(1)
        expect(await orm.em.fork().count(document, { ...scope, id: documentId })).toBe(outcome === 'rollback' ? 0 : 1)
        expect(await orm.em.fork().count(SalesDocumentCreationKey, { ...scope, creationKey })).toBe(outcome === 'rollback' ? 0 : 1)
        expect(await orm.em.fork().count(ActionLog, { ...scope, commandId: `sales.${kind}s.create` })).toBe(outcome === 'rollback' ? 0 : 1)
        expect(events.filter((event) => event.name === `sales.${kind}.created`)).toHaveLength(outcome === 'commit' ? 1 : 0)
        expect(events.filter((event) => event.name === 'query_index.upsert_one').map((event) => event.payload.recordId)).toEqual(outcome === 'commit' ? [documentId] : [])
        expect(mockCreateForFeature).toHaveBeenCalledTimes(outcome === 'commit' ? 1 : 0)
        const delivered = events.length
        await dataEngine.flushOrmEntityChanges()
        expect(events).toHaveLength(delivered)
        if (outcome === 'rollback') return
        await bus.undo(undoToken!, ctx)
        expect(await orm.em.fork().count(document, { ...scope, id: documentId })).toBe(0)
        const line = kind === 'order' ? salesEntities.SalesOrderLine : salesEntities.SalesQuoteLine
        expect(await orm.em.fork().count(line, scope)).toBe(0)
        expect(await orm.em.fork().findOneOrFail(SalesDocumentCreationKey, { ...scope, creationKey })).toMatchObject({ state: 'removed' })
      }, 60_000)

      it('admits a committed-key duplicate without allocating, logging, events or a later flush leak', async () => {
        const scope = await seed()
        const generator = new SalesDocumentNumberGenerator(orm.em.fork())
        const ctx = context(scope, generator, undefined, true)
        const em = ctx.container.resolve<EntityManager>('em')
        const bus = new CommandBus()
        const creationKey = `duplicate:${randomUUID()}`
        const first = await create(bus, kind, scope, ctx, { creationKey })
        const generate = jest.spyOn(generator, 'generate')
        const events = jest.fn(async () => undefined)
        ctx.container.register('eventBus', asValue({ emitEvent: events, emit: async () => undefined }))
        mockCreateForFeature.mockClear()
        ctx.beforeTransactionalWrite = jest.fn(async (manager: EntityManager, finalInput: unknown) => {
          expect(manager).toBe(em)
          expect(finalInput).toEqual(expect.objectContaining({ ...scope, creationKey }))
        })
        const run = async () => {
          const duplicate = await create(bus, kind, scope, { ...ctx, transactionalEm: em,
            ...(mode === 'token' ? { transactionLifetime: getTransactionLifetime(em)! } : {}),
          }, { creationKey })
          expect(duplicate.result).toEqual({ [`${kind}Id`]: resultId(first.result), duplicate: true })
          expect(duplicate.logEntry).toBeNull()
        }
        try {
          if (mode === 'token') await withAtomicFlush(em, [run], { transaction: true })
          else { await em.begin(); await run(); await em.commit() }
        } finally { if (em.isInTransaction()) await em.rollback() }
        expect(ctx.beforeTransactionalWrite).toHaveBeenCalledTimes(1)
        expect(generate).not.toHaveBeenCalled()
        expect(await orm.em.fork().count(ActionLog, { ...scope, commandId: `sales.${kind}s.create` })).toBe(1)
        await ctx.container.resolve<DefaultDataEngine>('dataEngine').flushOrmEntityChanges()
        expect(events).not.toHaveBeenCalled()
        expect(mockCreateForFeature).not.toHaveBeenCalled()
      }, 60_000)
    })
  })
})
