import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { commandRegistry, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { CustomEntity, CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import * as customerEntities from '../../data/entities'
import { DEAL_PRODUCT_SOURCES_DI_KEY } from '../../lib/dealLineSource'
import { createCustomersPrivacyHandler } from '../../lib/privacy'
import type { DealLineResult } from '../dealLineItems'
import '../deals'
import '../dealLineItems'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const { CustomerDeal, CustomerDealLineCreateReceipt, CustomerDealLineItem, CustomerDealPersonLink, CustomerEntity } = customerEntities
const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describePostgres('deal line commands', () => {
  let postgres: StartedTestContainer
  let orm: MikroORM<PostgreSqlDriver>
  let ctx: CommandRuntimeContext
  let markChange: jest.SpiedFunction<DefaultDataEngine['markOrmEntityChange']>
  let scope: { tenantId: string; organizationId: string }
  let dealId: string
  const activeCurrencies = new Set<string>()

  beforeAll(async () => {
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'line_test', POSTGRES_USER: 'line_test', POSTGRES_PASSWORD: 'line_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'line_test',
      user: 'line_test',
      password: 'line_test',
      entities: [...Object.values(customerEntities), Organization, Tenant, CustomEntity, CustomFieldDef, CustomFieldValue],
    })
    await orm.schema.create()
  }, 60000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  beforeEach(async () => {
    await orm.schema.clear()
    activeCurrencies.clear()
    activeCurrencies.add('EUR').add('USD')
    scope = { organizationId: randomUUID(), tenantId: randomUUID() }
    const em = orm.em.fork()
    const tenant = em.create(Tenant, { id: scope.tenantId, name: 'Line test tenant' })
    em.create(Organization, { id: scope.organizationId, tenant, name: 'Line test organization' })
    await em.flush()
    const container = createContainer()
    const requestEm = orm.em.fork({ useContext: true })
    const dataEngine = new DefaultDataEngine(requestEm, container)
    container.register({
      em: asValue(requestEm),
      dataEngine: asValue(dataEngine),
      cache: asValue(null),
      currencyPrecisionService: asValue({
        getDecimalPlaces: async ({ code }: { code: string }) => activeCurrencies.has(code) ? 2 : null,
      }),
    })
    markChange = jest.spyOn(dataEngine, 'markOrmEntityChange')
    ctx = {
      container, auth: null, systemActor: true, organizationScope: null, tenantId: scope.tenantId,
      selectedOrganizationId: scope.organizationId, organizationIds: [scope.organizationId],
    }
    dealId = await createDeal({ valueAmount: 500, valueCurrency: 'EUR' })
  })

  function command<Result = DealLineResult>(id: string) {
    return commandRegistry.get<unknown, Result>(`customers.${id}`)!
  }

  async function createDeal(fields: Record<string, unknown>) {
    const result = await command<{ dealId: string }>('deals.create').execute({ ...scope, title: 'Renewal', ...fields }, {
      ...ctx, auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
    })
    return result.dealId
  }

  const readDeal = () => orm.em.fork().findOneOrFail(CustomerDeal, dealId)
  const readLine = (id: string) => orm.em.fork().findOneOrFail(CustomerDealLineItem, id)

  async function readValue() {
    const deal = await readDeal()
    return {
      mode: deal.valueMode,
      amount: deal.valueAmount == null ? null : Number(deal.valueAmount),
      calculated: deal.calculatedValue ? Number(deal.calculatedValue.amount) : null,
    }
  }

  async function lineInput(fields: Record<string, unknown> = {}) {
    return {
      dealId, clientMutationId: randomUUID(), expectedDealUpdatedAt: (await readDeal()).updatedAt.toISOString(),
      name: 'Implementation', quantity: '3', unitPrice: { amount: '0.3333', currencyCode: 'EUR' }, ...fields,
    }
  }

  async function run(operation: 'create' | 'update' | 'delete', input: unknown) {
    const id = `deal_line_items.${operation}`
    const result = await command(id).execute(input, ctx)
    const log = await command(id).buildLog!({ input, result, ctx, snapshots: {} })
    const logEntry: CommandUndoLogEntry = {
      id: randomUUID(), commandId: `customers.${id}`, commandPayload: log?.payload,
      resourceId: log?.resourceId ?? null, tenantId: scope.tenantId, organizationId: scope.organizationId,
    }
    return { result, log, logEntry, replay: { input: undefined, ctx, logEntry } }
  }

  async function redo(operation: 'create' | 'update' | 'delete', entry: CommandUndoLogEntry) {
    return command(`deal_line_items.${operation}`).redo!({
      input: undefined, ctx, logEntry: { ...entry, updatedAt: new Date() },
    })
  }

  async function changeDeal(fields: Record<string, unknown>) {
    const update = command<{ dealId: string }>('deals.update')
    const input = { id: dealId, ...fields }
    const prepared = await update.prepare!(input, ctx)
    const result = await update.execute(input, ctx)
    const after = await update.captureAfter!(input, result, ctx)
    const commandPayload = { undo: { before: prepared?.before, after } }
    return () => update.undo!({
      input: undefined, ctx, logEntry: { id: randomUUID(), commandId: 'customers.deals.update', resourceId: dealId, commandPayload },
    })
  }

  async function deleteDeal() {
    const remove = command<{ dealId: string }>('deals.delete')
    const input = { id: dealId }
    const prepared = await remove.prepare!(input, ctx)
    const result = await remove.execute(input, ctx)
    const log = await remove.buildLog!({ input, result, ctx, snapshots: { before: prepared?.before } })
    const commandPayload = JSON.parse(JSON.stringify(log?.payload))
    return { log, undo: () => remove.undo!({
      input: undefined, ctx, logEntry: { id: randomUUID(), commandId: 'customers.deals.delete', resourceId: dealId, commandPayload },
    }) }
  }

  test('prices lines exactly and keeps a manual amount until lines take over', async () => {
    const first = await run('create', await lineInput())
    expect(first.result).toMatchObject({
      valueMode: 'manual', value: { amount: '500', currencyCode: 'EUR' },
      calculatedValue: { amount: '0.9999', currencyCode: 'EUR' }, replayed: false,
    })
    const second = await run('create', await lineInput({
      discountType: 'percent', discountPercent: '10', valueMode: 'line_items',
    }))
    expect(second.result).toMatchObject({ valueMode: 'line_items', value: { amount: '1.8998', currencyCode: 'EUR' } })
    expect((await readLine(second.result.id)).position).toBe(1)
    await run('delete', { id: first.result.id })
    const last = await run('delete', { id: second.result.id })
    expect(last.result).toMatchObject({ value: { amount: '0' }, calculatedValue: null })
    expect(await readValue()).toEqual({ mode: 'line_items', amount: 0, calculated: null })
  })

  test('requires the reviewed deal version and advances it on every write', async () => {
    const input = await lineInput()
    await expect(run('create', { ...input, expectedDealUpdatedAt: undefined })).rejects.toMatchObject({ status: 428 })
    const { result } = await run('create', input)
    await expect(run('create', { ...input, clientMutationId: randomUUID() })).rejects.toMatchObject({ status: 409 })
    const edited = await run('update', { id: result.id, quantity: '4', expectedDealUpdatedAt: result.dealUpdatedAt })
    expect(Date.parse(edited.result.dealUpdatedAt)).toBeGreaterThan(Date.parse(result.dealUpdatedAt))
    expect(Date.parse(edited.result.updatedAt)).toBeGreaterThan(Date.parse(result.updatedAt))
    await expect(run('delete', { id: result.id, expectedDealUpdatedAt: result.dealUpdatedAt })).rejects.toMatchObject({ status: 409 })
    expect(await orm.em.fork().count(CustomerDealLineItem)).toBe(1)
    const { entity, identifiers, action, events } = markChange.mock.calls.find(([call]) => call.entity instanceof CustomerDealLineItem)![0]
    expect(events?.buildPayload?.({ entity, identifiers, action })).toEqual({
      ...scope, id: result.id, dealId, updatedAt: result.updatedAt, dealUpdatedAt: result.dealUpdatedAt,
    })
  })

  test('replays a create from its receipt, even after the line and the deal changed', async () => {
    const input = await lineInput()
    const { result } = await run('create', input)
    await run('delete', { id: result.id })
    await command('deals.update').execute({ id: dealId, valueCurrency: 'USD' }, ctx)
    markChange.mockClear()
    ctx.container.register({ currencyPrecisionService: asValue({
      getDecimalPlaces: async () => { throw new Error('[internal] lookup failed') },
    }) })
    const replayed = await run('create', { ...input, discountType: 'none', sku: null })
    expect(replayed.result).toEqual({ ...result, replayed: true })
    expect(replayed.log).toEqual({ skipLog: true, replayable: false })
    expect(markChange).not.toHaveBeenCalled()
    expect(await orm.em.fork().count(CustomerDealLineItem)).toBe(1)
    await expect(run('create', { ...input, quantity: '4' })).rejects.toMatchObject({
      status: 409, body: { code: 'IDEMPOTENCY_KEY_REUSED' },
    })
  })

  test('creates one line for concurrent requests with one key', async () => {
    const input = await lineInput()
    const results = await Promise.all([run('create', input), run('create', input)])
    expect(results.map(({ result }) => result.replayed).sort()).toEqual([false, true])
    expect(await orm.em.fork().count(CustomerDealLineItem)).toBe(1)
  })

  test('writes nothing when the receipt cannot be saved', async () => {
    const connection = orm.em.getConnection()
    await connection.execute('alter table customer_deal_line_create_receipts add constraint blocked check (false) not valid')
    try {
      await expect(run('create', await lineInput({ valueMode: 'line_items' }))).rejects.toThrow('blocked')
    } finally {
      await connection.execute('alter table customer_deal_line_create_receipts drop constraint blocked')
    }
    expect(await orm.em.fork().count(CustomerDealLineItem)).toBe(0)
    expect(await readValue()).toEqual({ mode: 'manual', amount: 500, calculated: null })
  })

  test.each([
    [null, 'EUR', 'DEAL_CURRENCY_REQUIRED'],
    [' ', 'EUR', 'DEAL_CURRENCY_REQUIRED'],
    ['E1R', 'EUR', 'DEAL_CURRENCY_INVALID'],
    ['XTS', 'XTS', 'DEAL_CURRENCY_UNAVAILABLE'],
    ['USD', 'EUR', 'DEAL_LINES_CURRENCY_MISMATCH'],
  ])('rejects a line on a deal in %j priced in %s', async (valueCurrency, currencyCode, code) => {
    await orm.em.fork().nativeUpdate(CustomerDeal, { id: dealId }, { valueCurrency })
    await expect(run('create', await lineInput({ unitPrice: { amount: '1', currencyCode } }))).rejects.toMatchObject({
      status: 400, body: { code },
    })
    const em = orm.em.fork()
    expect(await em.count(CustomerDealLineItem) + await em.count(CustomerDealLineCreateReceipt)).toBe(0)
  })

  test('normalizes the deal currency for lines without rewriting the deal', async () => {
    await orm.em.fork().nativeUpdate(CustomerDeal, { id: dealId }, { valueCurrency: 'eur' })
    const { result } = await run('create', await lineInput())
    expect((await readDeal()).valueCurrency).toBe('eur')
    activeCurrencies.delete('EUR')
    await expect(run('update', { id: result.id, unitPrice: { amount: '2', currencyCode: 'EUR' } })).resolves.toMatchObject({
      result: { calculatedValue: { amount: '6', currencyCode: 'EUR' } },
    })
  })

  test('accepts product references only from an installed source', async () => {
    const reference = { source: 'catalog', productId: randomUUID() }
    await expect(run('create', await lineInput(reference))).rejects.toMatchObject({
      status: 400, body: { code: 'DEAL_LINE_SOURCE_UNAVAILABLE' },
    })
    const resolve = jest.fn(async ({ source, productId }: { source: string; productId: string }) =>
      productId === reference.productId ? { source, productId, variantId: null } : null)
    ctx.container.register({ [DEAL_PRODUCT_SOURCES_DI_KEY]: asValue({ resolve }) })
    const { result } = await run('create', await lineInput(reference))
    expect(resolve).toHaveBeenCalledWith(
      { ...reference, variantId: null, quantity: '3', currency: 'EUR' }, { ...scope, userId: null },
    )
    await expect(run('update', { id: result.id, productId: randomUUID() })).rejects.toMatchObject({
      status: 400, body: { code: 'DEAL_LINE_SOURCE_NOT_FOUND' },
    })
    ctx.container.register({ [DEAL_PRODUCT_SOURCES_DI_KEY]: asValue(undefined) })
    await run('update', { id: result.id, name: 'Renamed' })
    expect(await readLine(result.id)).toMatchObject({ name: 'Renamed', ...reference })
  })

  test('undoes and redoes a line together with the value mode it changed', async () => {
    const { result, logEntry, replay } = await run('create', await lineInput({ valueMode: 'line_items' }))
    await command('deals.update').execute({ id: dealId, title: 'New title' }, ctx)
    await command('deal_line_items.create').undo!(replay)
    expect(await readValue()).toEqual({ mode: 'manual', amount: 500, calculated: null })
    expect((await readLine(result.id)).deletedAt).toBeInstanceOf(Date)
    expect((await readDeal()).title).toBe('New title')
    await redo('create', logEntry)
    expect(await readValue()).toEqual({ mode: 'line_items', amount: 0.9999, calculated: 0.9999 })
    expect((await readLine(result.id)).deletedAt).toBeNull()

    const edited = await run('update', { id: result.id, quantity: '10', discountType: 'fixed', discountAmount: { amount: '1', currencyCode: 'EUR' } })
    expect((await readValue()).amount).toBe(2.333)
    await command('deal_line_items.update').undo!(edited.replay)
    expect(await readLine(result.id)).toMatchObject({ discountType: 'none', discountAmount: null })
    expect((await readValue()).amount).toBe(0.9999)
    await redo('update', edited.logEntry)

    const removed = await run('delete', { id: result.id })
    await command('deal_line_items.delete').undo!(removed.replay)
    expect((await readValue()).amount).toBe(2.333)
    await redo('delete', removed.logEntry)
    expect(await readValue()).toEqual({ mode: 'line_items', amount: 0, calculated: null })
  })

  test('refuses to undo a line after a later line or value change', async () => {
    const first = await run('create', await lineInput())
    const second = await run('update', { id: first.result.id, quantity: '5' })
    await expect(command('deal_line_items.create').undo!(first.replay)).rejects.toMatchObject({ status: 409 })
    await command('deals.update').execute({ id: dealId, valueAmount: 700 }, ctx)
    await expect(command('deal_line_items.update').undo!(second.replay)).rejects.toMatchObject({ status: 409 })
    expect(Number((await readLine(first.result.id)).quantity)).toBe(5)
  })

  test('restores a deleted deal with every line, receipt and version', async () => {
    const input = await lineInput({ valueMode: 'line_items' })
    const kept = await run('create', input)
    const removed = await run('create', await lineInput({ name: 'Removed' }))
    await run('delete', { id: removed.result.id })
    const lines = async () => (await orm.em.fork().find(CustomerDealLineItem, {}, { orderBy: { id: 'asc' } })).map((line) => ({
      id: line.id, name: line.name, updatedAt: line.updatedAt, deletedAt: line.deletedAt ?? null, total: line.lineTotal.amount,
    }))
    const before = { lines: await lines(), value: await readValue(), version: (await readDeal()).updatedAt }
    const removal = await deleteDeal()
    expect(removal.log?.snapshotBefore).not.toHaveProperty('lines')
    expect(removal.log?.snapshotBefore).not.toHaveProperty('lineReceipts')
    const em = orm.em.fork()
    expect(await em.count(CustomerDeal) + await em.count(CustomerDealLineItem) + await em.count(CustomerDealLineCreateReceipt)).toBe(0)

    await removal.undo()
    expect(await lines()).toEqual(before.lines)
    expect(await readValue()).toEqual(before.value)
    expect((await readDeal()).updatedAt.getTime()).toBeGreaterThan(before.version.getTime())
    expect((await run('create', input)).result).toEqual({ ...kept.result, replayed: true })
  })

  test('restores the lines of a deleted deal that another undo recreated first', async () => {
    const undoTitle = await changeDeal({ title: 'Changed' })
    const { result } = await run('create', await lineInput({ valueMode: 'line_items' }))
    const { undo } = await deleteDeal()
    await undoTitle()
    expect(await readValue()).toEqual({ mode: 'manual', amount: 500, calculated: null })
    await undo()
    expect(await readLine(result.id)).toMatchObject({ dealId, deletedAt: null })
    expect(await orm.em.fork().count(CustomerDealLineCreateReceipt)).toBe(1)
    expect(await readValue()).toEqual({ mode: 'manual', amount: 500, calculated: 0.9999 })
  })

  test('rejects deleting a deal whose lines changed after it was reviewed', async () => {
    const reviewed = (await readDeal()).updatedAt.toISOString()
    await run('create', await lineInput())
    const request = (version: string) => new Request('http://localhost/api/customers/deals', {
      method: 'DELETE', headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: version },
    })
    const remove = (version: string) => command('deals.delete').execute({ id: dealId }, { ...ctx, request: request(version) })
    await expect(remove(reviewed)).rejects.toMatchObject({ status: 409 })
    expect(await orm.em.fork().count(CustomerDealLineItem)).toBe(1)
    await remove((await readDeal()).updatedAt.toISOString())
    expect(await orm.em.fork().count(CustomerDeal)).toBe(0)
  })

  test('limits system calls to their own tenant', async () => {
    const { result } = await run('create', await lineInput())
    for (const tenantId of [null, randomUUID()]) {
      const foreign = { ...ctx, tenantId, selectedOrganizationId: null, organizationIds: null }
      await expect(command('deal_line_items.delete').execute({ id: result.id }, foreign)).rejects.toMatchObject({ status: 404 })
      await expect(command('deal_line_items.create').execute(await lineInput(), foreign)).rejects.toMatchObject({ status: 404 })
    }
    expect(await orm.em.fork().count(CustomerDealLineItem, { deletedAt: null })).toBe(1)
  })

  test('erases and reports a line that was being saved when a person was erased', async () => {
    const em = orm.em.fork()
    const person = em.create(CustomerEntity, { ...scope, kind: 'person', displayName: 'Ada' })
    em.create(CustomerDealPersonLink, { deal: em.getReference(CustomerDeal, dealId), person })
    await em.flush()
    const input = await lineInput({ name: 'Workshop for Ada' })
    const { line, erasure } = await orm.em.fork().transactional(async (transactionalEm) => {
      const saved = await command('deal_line_items.create').execute(input, { ...ctx, transactionalEm })
      const pending = createCustomersPrivacyHandler(orm.em.fork()).eraseSubject!(
        { scope, subject: { kind: 'customers:person', id: person.id }, lookup: {} },
        { dryRun: false, mode: 'hard_delete' },
      )
      const waiting = async () => (await orm.em.fork().execute(
        `select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      )).length > 0
      while (!(await waiting())) await new Promise((resolve) => setTimeout(resolve, 20))
      return { line: saved, erasure: pending }
    })
    const result = await erasure
    expect(result.deletedRefs).toContainEqual({
      entityType: 'customers:customer_deal_line_item', recordId: line.id, organizationId: scope.organizationId,
    })
    const after = orm.em.fork()
    expect(await after.count(CustomerDeal) + await after.count(CustomerDealLineItem) + await after.count(CustomerDealLineCreateReceipt)).toBe(0)
  })

  test('refuses to undo the deal creation while a line or receipt exists', async () => {
    const { result } = await run('create', await lineInput())
    await run('delete', { id: result.id })
    await expect(command('deals.create').undo!({
      input: undefined, ctx, logEntry: { id: randomUUID(), commandId: 'customers.deals.create', resourceId: dealId },
    })).rejects.toMatchObject({ status: 409 })
    expect(await orm.em.fork().count(CustomerDeal, dealId)).toBe(1)
  })

  test('keeps one value authority on deal updates', async () => {
    await run('create', await lineInput())
    const update = (fields: Record<string, unknown>) => command('deals.update').execute({ id: dealId, ...fields }, ctx)
    await update({ valueMode: 'line_items' })
    expect(await readValue()).toEqual({ mode: 'line_items', amount: 0.9999, calculated: 0.9999 })
    await update({ title: 'Unrelated' })
    expect((await readValue()).mode).toBe('line_items')
    await expect(update({ valueMode: 'line_items', valueAmount: 5 })).rejects.toMatchObject({ status: 400 })
    await expect(update({ valueCurrency: 'USD' })).rejects.toMatchObject({ body: { code: 'DEAL_LINES_CURRENCY_MISMATCH' } })
    await update({ valueMode: 'manual' })
    expect(await readValue()).toEqual({ mode: 'manual', amount: 0.9999, calculated: 0.9999 })
    await update({ valueMode: 'line_items' })
    await update({ valueAmount: 42 })
    expect(await readValue()).toEqual({ mode: 'manual', amount: 42, calculated: 0.9999 })
  })

  test('undoes a deal update without corrupting lines added later', async () => {
    const undoAmount = await changeDeal({ valueAmount: 500.5 })
    const undoCurrency = await changeDeal({ valueCurrency: 'USD' })
    const undoTitle = await changeDeal({ title: 'Changed' })
    const { result } = await run('create', await lineInput({ unitPrice: { amount: '10', currencyCode: 'USD' } }))
    await expect(undoCurrency()).rejects.toMatchObject({ body: { code: 'DEAL_LINES_CURRENCY_MISMATCH' } })
    const undoMode = await changeDeal({ valueMode: 'line_items' })
    await expect(undoAmount()).rejects.toMatchObject({ status: 409 })
    await undoTitle()
    expect(await readValue()).toEqual({ mode: 'line_items', amount: 30, calculated: 30 })
    await undoMode()
    expect(await readValue()).toEqual({ mode: 'manual', amount: 500.5, calculated: 30 })
    await undoAmount()
    expect(await readValue()).toEqual({ mode: 'manual', amount: 500, calculated: 30 })
    await run('delete', { id: result.id })
    await undoCurrency()
    expect((await readDeal()).valueCurrency).toBe('EUR')
  })
})
