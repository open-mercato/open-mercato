import { randomUUID } from 'node:crypto'
import { EntitySchema } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { CacheService } from '@open-mercato/cache'
import { transactionCommitSubscriber } from '../../db/afterCommit'
import {
  buildEnricherPresenceCacheKey,
  evaluateEnricherPresence,
  resetEnricherPresenceStateForTests,
} from '../enricher-presence'
import {
  enricherPresenceSubscriber,
  resetEnricherPresenceSubscriberStateForTests,
  setEnricherPresenceDefaultCache,
} from '../enricher-presence-subscriber'
import { registerResponseEnrichers } from '../enricher-registry'

class GuardedItem {
  id!: string
  organizationId!: string
  tenantId!: string
  label!: string
  deletedAt!: Date | null
}

const guardedItemSchema = new EntitySchema<GuardedItem>({
  class: GuardedItem,
  tableName: 'presence_guarded_items',
  properties: {
    id: { type: 'uuid', primary: true },
    organizationId: { type: 'uuid', fieldName: 'organization_id' },
    tenantId: { type: 'uuid', fieldName: 'tenant_id' },
    label: { type: 'text' },
    deletedAt: { type: 'datetime', fieldName: 'deleted_at', nullable: true },
  },
})

const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describePostgres('enricherPresenceSubscriber PostgreSQL transaction & fork lifecycle', () => {
  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>> | undefined
  let cache: CacheService

  const testEnricher = {
    id: 'test.presence-pg',
    targetEntity: 'test.parent',
    presenceGuard: { tables: ['presence_guarded_items'] },
    enrichOne: async (record: Record<string, unknown>) => record,
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const databaseName = 'enricher_presence_test'
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: databaseName, POSTGRES_PASSWORD: password })
      .withLabels({ 'open-mercato.test': 'enricher-presence-subscriber' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: databaseName,
      user: 'postgres',
      password,
      entities: [guardedItemSchema],
      subscribers: [transactionCommitSubscriber, enricherPresenceSubscriber],
    })
    await orm.schema.create()
  }, 120_000)

  beforeEach(() => {
    resetEnricherPresenceStateForTests()
    resetEnricherPresenceSubscriberStateForTests()
    cache = new CacheService({ strategy: 'memory' })
    setEnricherPresenceDefaultCache(cache)
    registerResponseEnrichers([{ moduleId: 'test', enrichers: [testEnricher] }])
  })

  afterAll(async () => {
    registerResponseEnrichers([])
    resetEnricherPresenceSubscriberStateForTests()
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it('invalidates on commit, preserves cache on rollback and savepoint rollback, and works across fork({ freshEventManager: true })', async () => {
    if (!orm) throw new Error('[internal] Integration ORM not initialized')
    const tenantId = randomUUID()
    const orgId = randomUUID()
    const ctx = {
      tenantId,
      organizationId: orgId,
      userId: randomUUID(),
      em: orm.em.fork(),
      container: { resolve: () => cache },
    }

    // Prime cached false
    expect(await evaluateEnricherPresence(testEnricher, ctx, cache)).toEqual({
      shouldRun: false,
      reason: 'miss_empty',
    })
    expect(await evaluateEnricherPresence(testEnricher, ctx, cache)).toEqual({
      shouldRun: false,
      reason: 'hit_empty',
    })

    // 1. Rolled-back transaction must NOT invalidate cached false
    await expect(
      orm.em.fork().transactional(async (txEm) => {
        const row = txEm.create(GuardedItem, {
          id: randomUUID(),
          tenantId,
          organizationId: orgId,
          label: 'rolled-back',
          deletedAt: null,
        })
        await txEm.persist(row).flush()
        throw new Error('force rollback')
      }),
    ).rejects.toThrow('force rollback')
    expect(await evaluateEnricherPresence(testEnricher, ctx, cache)).toEqual({
      shouldRun: false,
      reason: 'hit_empty',
    })

    // 2. Rolled-back savepoint inside a committing outer transaction must NOT invalidate
    await orm.em.fork().transactional(async (outerEm) => {
      await expect(
        outerEm.transactional(async (innerEm) => {
          const row = innerEm.create(GuardedItem, {
            id: randomUUID(),
            tenantId,
            organizationId: orgId,
            label: 'savepoint-rolled-back',
            deletedAt: null,
          })
          await innerEm.persist(row).flush()
          throw new Error('rollback savepoint')
        }),
      ).rejects.toThrow('rollback savepoint')
    })
    expect(await evaluateEnricherPresence(testEnricher, ctx, cache)).toEqual({
      shouldRun: false,
      reason: 'hit_empty',
    })

    // 3. Commit via fork({ freshEventManager: true }) inherits subscriber from ORM config and invalidates
    const freshFork = orm.em.fork({ freshEventManager: true })
    const committedId = randomUUID()
    await freshFork.transactional(async (txEm) => {
      const row = txEm.create(GuardedItem, {
        id: committedId,
        tenantId,
        organizationId: orgId,
        label: 'committed',
        deletedAt: null,
      })
      await txEm.persist(row).flush()
    })

    const cacheKey = buildEnricherPresenceCacheKey('presence_guarded_items', tenantId, orgId)
    expect(await cache.get(cacheKey)).toBeNull()
    expect(await evaluateEnricherPresence(testEnricher, ctx, cache)).toEqual({
      shouldRun: true,
      reason: 'miss_present',
    })

    // 4. Soft-delete commit invalidates cached true -> subsequent read sees empty again
    const deleteFork = orm.em.fork({ freshEventManager: true })
    const found = await deleteFork.findOneOrFail(GuardedItem, { id: committedId })
    found.deletedAt = new Date()
    await deleteFork.flush()

    expect(await evaluateEnricherPresence(testEnricher, ctx, cache)).toEqual({
      shouldRun: false,
      reason: 'miss_empty',
    })
  })
})
