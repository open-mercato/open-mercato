/** @jest-environment node */
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import type { EntityMergeParticipantInput } from '@open-mercato/shared/lib/entities/merge-participants'
import { CatalogPriceKind, CatalogProductPrice } from '../../data/entities'
import { lockCatalogPriceCustomers, writeCatalogPrices } from '../customer-price-lock'
import { lockEntityReferences } from '@open-mercato/shared/lib/entities/reference-lock'
import { buildCustomerPriceChoices, mergeCustomerPrices } from '../customer-merge-participant'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))
const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const leftId = '33333333-3333-4333-8333-333333333333'
const rightId = '44444444-4444-4444-8444-444444444444'

describePostgres('catalog customer merge atomic price groups', () => {
  let postgres: StartedTestContainer
  let orm: MikroORM<PostgreSqlDriver>
  let context: EntityMergeParticipantInput
  let prices: CatalogProductPrice[]
  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'catalog_test', POSTGRES_USER: 'catalog_test', POSTGRES_PASSWORD: 'catalog_test' })
      .withExposedPorts(5432).withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2)).start()
    orm = await MikroORM.init({ driver: PostgreSqlDriver, host: postgres.getHost(), port: postgres.getMappedPort(5432), dbName: 'catalog_test', user: 'catalog_test', password: 'catalog_test', entities: [CatalogProductPrice] })
    await orm.schema.create()
    await orm.em.execute('create table custom_field_values (entity_id text, record_id text, tenant_id uuid, organization_id uuid)')
    await orm.em.execute('create table customer_entities (id uuid primary key, tenant_id uuid not null, organization_id uuid not null, deleted_at timestamptz)')
  }, 60000)
  afterAll(async () => { await orm?.close(true); await postgres?.stop() })
  beforeEach(async () => {
    await orm.schema.clear()
    await orm.em.execute('delete from custom_field_values')
    await orm.em.execute('delete from customer_entities')
    for (const id of [leftId, rightId]) await orm.em.execute('insert into customer_entities (id, tenant_id, organization_id) values (?, ?, ?)', [id, tenantId, organizationId])
    const em = orm.em.fork()
    const kind = em.create(CatalogPriceKind, { tenantId, organizationId, code: 'regular', title: 'Regular' })
    em.persist(kind)
    prices = [leftId, leftId, rightId, rightId].map((customerId, index) => em.create(CatalogProductPrice, { tenantId, organizationId, customerId, priceKind: kind, currencyCode: 'PLN', unitPriceNet: String(10 + index), maxQuantity: index + 10 }))
    em.persist(prices)
    await em.flush()
    for (const price of prices) await em.execute('insert into custom_field_values (entity_id, record_id, tenant_id, organization_id) values (?, ?, ?, ?)', ['catalog:catalog_product_price', price.id, tenantId, organizationId])
    const choices = buildCustomerPriceChoices(prices, leftId, rightId)
    context = { em: orm.em.fork(), entityId: 'customers:customer_entity', tenantId, organizationId, sourceId: leftId, survivorId: rightId, callerHasFeatures: async () => true, decisionContext: { leftId, rightId, confirmations: [], choices: Object.fromEntries(choices.map((choice) => [choice.key, { side: 'left', left: choice.left, right: choice.right }])) } }
  })
  test('rollback restores every hard-deleted rejected row and original ownership', async () => {
    await context.em.begin()
    await mergeCustomerPrices(context)
    expect(await context.em.count(CatalogProductPrice, {})).toBe(2)
    await context.em.rollback()
    const restored = await orm.em.fork().find(CatalogProductPrice, {}, { orderBy: { id: 'asc' } })
    expect(restored).toHaveLength(4)
    expect(await orm.em.execute('select * from custom_field_values')).toHaveLength(4)
    expect(restored.filter((price) => price.customerId === leftId)).toHaveLength(2)
  })
  test('commit retains the complete selected set under the survivor', async () => {
    await context.em.begin()
    await mergeCustomerPrices(context)
    await context.em.commit()
    const kept = await orm.em.fork().find(CatalogProductPrice, {})
    expect(kept.map((price) => price.id).sort()).toEqual(prices.slice(0, 2).map((price) => price.id).sort())
    expect(kept.every((price) => price.customerId === rightId)).toBe(true)
    expect(await orm.em.execute('select * from custom_field_values')).toHaveLength(2)
  })
  test.each(['addition', 'removal', 'version'] as const)('rejects concurrent %s before deleting the chosen sets', async (change) => {
    const writer = orm.em.fork()
    if (change === 'addition') {
      writer.persist(writer.create(CatalogProductPrice, { tenantId, organizationId, customerId: leftId, priceKind: prices[0].priceKind.id, currencyCode: 'PLN', unitPriceNet: '99' }))
      await writer.flush()
    } else if (change === 'removal') await writer.nativeDelete(CatalogProductPrice, { id: prices[0].id })
    else await writer.nativeUpdate(CatalogProductPrice, { id: prices[0].id }, { updatedAt: new Date('2030-01-01'), unitPriceNet: '99' })
    const count = await writer.count(CatalogProductPrice, {})
    await context.em.begin()
    await expect(mergeCustomerPrices(context)).rejects.toMatchObject({ status: 409 })
    await context.em.rollback()
    expect(await writer.count(CatalogProductPrice, {})).toBe(count)
  })
  test('writer locks persist through flush and release only after transaction commit', async () => {
    const writer = orm.em.fork()
    let advisoryLocks = 0
    await writeCatalogPrices(writer, async () => {
      await lockCatalogPriceCustomers(writer, [{ tenantId, organizationId, customerId: leftId }])
      await writer.flush()
      const rows = await writer.execute("select count(*)::int as count from pg_locks where pid = pg_backend_pid() and locktype = 'advisory' and granted")
      advisoryLocks = rows[0].count
    })
    expect(advisoryLocks).toBe(1)
    expect(writer.isInTransaction()).toBe(false)
  })
  test('writer waiting behind a merge rejects the now deleted customer', async () => {
    const merger = orm.em.fork()
    await merger.begin()
    await lockEntityReferences(merger, [{ tenantId, organizationId, entityId: 'customers:customer_entity', recordId: leftId }])
    const writer = orm.em.fork()
    const outcome = writeCatalogPrices(writer, () => lockCatalogPriceCustomers(writer, [{ tenantId, organizationId, customerId: leftId }])).then(() => null, (error: unknown) => error)
    await merger.execute('update customer_entities set deleted_at = now() where id = ?', [leftId])
    await merger.commit()
    expect(await outcome).toMatchObject({ status: 409 })
    expect(writer.isInTransaction()).toBe(false)
  })

})
