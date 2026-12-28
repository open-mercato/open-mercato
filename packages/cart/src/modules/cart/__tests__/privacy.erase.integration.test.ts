import { randomUUID } from 'node:crypto'
import { MikroORM, ReflectMetadataProvider } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { Cart, CartIdempotencyKey, CartLine, CartMergeLog, CartPromotionApplication } from '../data/entities'
import { createCartPrivacyHandler } from '../lib/privacy'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('cart hard deletion on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'cart_test', POSTGRES_USER: 'cart_test', POSTGRES_PASSWORD: 'cart_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'cart_test',
      user: 'cart_test',
      password: 'cart_test',
      metadataProvider: ReflectMetadataProvider,
      entities: [Cart, CartLine, CartPromotionApplication, CartIdempotencyKey, CartMergeLog],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  async function seed(shared: boolean) {
    const em = orm.em.fork()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const subject = { kind: 'customers:person', id: randomUUID() }
    const otherCustomer = randomUUID()
    const now = new Date()
    const fields = {
      ...scope,
      channel: 'storefront' as const,
      currencyCode: 'USD',
      locale: 'en',
      taxMode: 'net' as const,
      buyerDigest: 'fixture',
      totals: {},
      totalsComputedAt: now,
      lastActivityAt: now,
      expiresAt: now,
    }
    const source = em.create(Cart, {
      ...fields, tokenHash: randomUUID(), customerId: subject.id, email: 'subject@example.invalid',
    })
    const target = em.create(Cart, {
      ...fields, tokenHash: randomUUID(), customerId: shared ? otherCustomer : subject.id,
    })
    await em.flush()
    const line = em.create(CartLine, {
      ...scope,
      cartId: source.id,
      lineNumber: 1,
      productId: randomUUID(),
      name: 'Fixture',
      quantity: '1',
      pricedAt: now,
      lineTotals: {},
      addedByActorType: 'buyer',
    })
    const log = em.create(CartMergeLog, {
      ...scope,
      sourceCartId: source.id,
      targetCartId: target.id,
      strategy: 'sum',
      sourceSnapshot: [{ customerEmail: 'subject@example.invalid' }],
      outcome: [],
      mergedByActorType: 'buyer',
    })
    await em.flush()
    return { request: { scope, subject, lookup: {} }, source, target, line, log, otherCustomer }
  }

  it('physically removes a solely owned merge, its carts and lines, and retries cleanly', async () => {
    const { request, source, target, line, log } = await seed(false)
    const handler = createCartPrivacyHandler(orm.em.fork())
    const preview = await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: true })

    expect(preview).toMatchObject({ deleted: 4, anonymized: 0, blockers: [] })
    expect(await orm.em.fork().count(Cart, { id: source.id })).toBe(1)
    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: false })).toEqual(preview)

    const verification = orm.em.fork()
    expect(await verification.count(Cart, { id: { $in: [source.id, target.id] } })).toBe(0)
    expect(await verification.count(CartLine, { id: line.id })).toBe(0)
    expect(await verification.count(CartMergeLog, { id: log.id })).toBe(0)
    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: false }))
      .toMatchObject({ deleted: 0, blockers: [] })
  })

  it('refuses strict deletion of a linked cart and preserves the other party during fallback', async () => {
    const { request, source, target, line, log, otherCustomer } = await seed(true)
    const handler = createCartPrivacyHandler(orm.em.fork())

    expect(await handler.eraseSubject!(request, { mode: 'hard_delete', dryRun: false }))
      .toMatchObject({ deleted: 0, blockers: [{ reason: 'referential_integrity' }] })
    expect(await orm.em.fork().count(CartLine, { id: line.id })).toBe(1)

    const fallback = { mode: 'hard_delete', dryRun: false, fallbackToAnonymize: true } as const
    expect(await handler.eraseSubject!(request, fallback)).toMatchObject({
      deleted: 1, anonymized: 2, retained: [{ reason: 'other_party' }], blockers: [],
    })
    const verification = orm.em.fork()
    expect(await verification.findOneOrFail(Cart, source.id)).toMatchObject({ customerId: null, email: null })
    expect(await verification.findOneOrFail(Cart, target.id)).toMatchObject({ customerId: otherCustomer })
    expect(await verification.findOneOrFail(CartMergeLog, log.id)).toMatchObject({ sourceSnapshot: [] })
    expect(await handler.eraseSubject!(request, fallback)).toMatchObject({ deleted: 0, blockers: [] })
  })
})
