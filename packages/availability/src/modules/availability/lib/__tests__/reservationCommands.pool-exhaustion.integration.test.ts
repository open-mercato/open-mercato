/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  beginTransactionLifetime,
  completeTransactionLifetime,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { availabilityProviderRegistry } from '@open-mercato/shared/lib/availability'
import * as wmsEntities from '@open-mercato/core/modules/wms/data/entities'
import {
  InventoryBalance,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
} from '@open-mercato/core/modules/wms/data/entities'
import { WmsReservationService } from '@open-mercato/core/modules/wms/lib/wmsReservationService'
import { AvailabilityPolicy, AvailabilityReservation } from '../../data/entities'
import { createPolicyResolutionService } from '../policyResolution'
import type { ReserveAvailabilityResult } from '../reservationCommands'
import { CATALOG_VARIANTS_TABLE_SQL, seedCatalogVariant } from './reservationCatalogFixture'
import '../../commands/reservations'

type RecordedEvent = { eventId: string; payload: Record<string, unknown> }

const mockRecordedEvents: RecordedEvent[] = []

jest.mock('../../events', () => {
  const actual = jest.requireActual('../../events')
  return {
    ...actual,
    emitAvailabilityEvent: jest.fn(async (eventId: string, payload: Record<string, unknown>) => {
      mockRecordedEvents.push({ eventId, payload })
    }),
  }
})

jest.mock('@open-mercato/core/modules/wms/events', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/wms/events')
  return {
    ...actual,
    emitWmsEvent: jest.fn(async (eventId: string, payload: Record<string, unknown>) => {
      mockRecordedEvents.push({ eventId, payload })
    }),
  }
})

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'availability_pool_test'
const DATABASE_USER = 'availability_pool'
const DATABASE_PASSWORD = 'availability_pool'
const CONCURRENCY = 4
const CONNECTION_ACQUIRE_TIMEOUT_MS = 1_500
const CASE_TIMEOUT_MS = 30_000

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

type Scope = { tenantId: string; organizationId: string }

type StockedVariant = { catalogProductId: string; catalogVariantId: string }

type CallerRun = { result: ReserveAvailabilityResult; eventsBeforeCommit: number; sourceId: string }

const entityClasses = [
  ...Object.values(wmsEntities),
  AvailabilityPolicy,
  AvailabilityReservation,
]

function eventsNamed(eventId: string): RecordedEvent[] {
  return mockRecordedEvents.filter((event) => event.eventId === eventId)
}

function eventsForSource(sourceId: string): RecordedEvent[] {
  return mockRecordedEvents.filter((event) => event.payload.sourceId === sourceId)
}

function errorMessageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

describeWithPostgres('availability.reserve with a connection pool sized to its concurrent callers (PostgreSQL)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: TestOrm | undefined
  let container: CommandRuntimeContext['container']

  function activeOrm(): TestOrm {
    if (!orm) throw new Error('[internal] PostgreSQL test ORM unavailable')
    return orm
  }

  function buildContainer(): CommandRuntimeContext['container'] {
    const services: Record<string, unknown> = {}
    const resolver = { resolve: (name: string) => services[name] }
    services.em = activeOrm().em
    services.wmsReservationService = new WmsReservationService()
    services.ProductInventoryProfile = ProductInventoryProfile
    services.policyResolutionService = createPolicyResolutionService(
      resolver as unknown as { resolve: <T = unknown>(name: string) => T },
    )
    return resolver as unknown as CommandRuntimeContext['container']
  }

  function callerCtx(scope: Scope, transactionalEm?: EntityManager): CommandRuntimeContext {
    return {
      container,
      auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
      organizationScope: null,
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
      ...(transactionalEm ? { transactionalEm } : {}),
    } as CommandRuntimeContext
  }

  async function seedLastUnit(scope: Scope): Promise<StockedVariant> {
    const em = activeOrm().em.fork()
    const suffix = randomUUID().slice(0, 8)
    const catalogProductId = randomUUID()
    const catalogVariantId = randomUUID()
    const warehouse = em.create(Warehouse, { ...scope, name: `Main ${suffix}`, code: `WH-${suffix}`, isActive: true })
    const location = em.create(WarehouseLocation, { ...scope, warehouse, code: `BIN-${suffix}`, type: 'bin', isActive: true })
    em.create(InventoryBalance, {
      ...scope,
      warehouse,
      location,
      catalogVariantId,
      quantityOnHand: '1',
      quantityReserved: '0',
      quantityAllocated: '0',
    })
    await seedCatalogVariant(em, scope, catalogProductId, catalogVariantId)
    em.create(ProductInventoryProfile, {
      ...scope,
      catalogProductId,
      catalogVariantId,
      defaultUom: 'unit',
      defaultStrategy: 'fifo',
    })
    await em.flush()
    return { catalogProductId, catalogVariantId }
  }

  function reserveInput(scope: Scope, variant: StockedVariant, sourceId: string) {
    return {
      ...scope,
      items: [{ ...variant, quantity: 1 }],
      sourceType: 'checkout',
      sourceId,
      idempotencyKey: `pool-${randomUUID()}`,
    }
  }

  async function withCallerTransaction<T>(work: (callerEm: EntityManager) => Promise<T>): Promise<T> {
    const callerEm = activeOrm().em.fork() as EntityManager
    await callerEm.begin()
    const lifetime = beginTransactionLifetime(callerEm)
    let result: T
    try {
      result = await work(callerEm)
    } catch (error) {
      await callerEm.rollback()
      await completeTransactionLifetime(callerEm, lifetime, 'rolled_back')
      throw error
    }
    await callerEm.commit()
    await completeTransactionLifetime(callerEm, lifetime, 'committed')
    return result
  }

  function reserveHandler() {
    const handler = commandRegistry.get<unknown, ReserveAvailabilityResult>('availability.reserve')
    if (!handler) throw new Error('[internal] availability.reserve is not registered')
    return handler
  }

  async function reservedQuantity(scope: Scope, catalogVariantId: string): Promise<number> {
    const balances = await activeOrm().em.fork().find(InventoryBalance, { ...scope, catalogVariantId })
    return balances.reduce((total, balance) => total + Number(balance.quantityReserved), 0)
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: DATABASE_NAME, POSTGRES_USER: DATABASE_USER, POSTGRES_PASSWORD: DATABASE_PASSWORD })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .withStartupTimeout(120_000)
      .start()
    orm = (await MikroORM.init({
      driver: PostgreSqlDriver,
      entities: entityClasses,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      debug: false,
      pool: { min: 0, max: CONCURRENCY },
      driverOptions: { connectionTimeoutMillis: CONNECTION_ACQUIRE_TIMEOUT_MS },
    })) as TestOrm
    await orm.schema.create()
    await orm.em.fork().execute(CATALOG_VARIANTS_TABLE_SQL)
    availabilityProviderRegistry.register({ id: 'wms', getAvailability: async () => ({ byItem: {} }) })
    container = buildContainer()
  }, 180_000)

  beforeEach(() => {
    mockRecordedEvents.length = 0
  })

  afterAll(async () => {
    availabilityProviderRegistry.reset()
    await orm?.close(true)
    await postgres?.stop()
  }, 60_000)

  it(`finishes ${CONCURRENCY} last-unit reserves on the callers' own transactions and runs their post-commit work after each commit`, async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const variant = await seedLastUnit(scope)
    const reserve = reserveHandler()

    const outcomes = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, () =>
        withCallerTransaction(async (callerEm): Promise<CallerRun> => {
          const sourceId = randomUUID()
          const result = await reserve.execute(reserveInput(scope, variant, sourceId), callerCtx(scope, callerEm))
          return { result, eventsBeforeCommit: eventsForSource(sourceId).length, sourceId }
        }),
      ),
    )

    const failures = outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [errorMessageOf(outcome.reason)] : []))
    expect(failures).toEqual([])
    const runs = outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []))
    const winners = runs.filter((run) => run.result.reserved)
    const losers = runs.filter((run) => !run.result.reserved)
    expect(winners).toHaveLength(1)
    expect(losers).toHaveLength(CONCURRENCY - 1)
    for (const loser of losers) {
      expect(loser.result.shortfall).toEqual([expect.objectContaining({ requested: 1, available: 0 })])
    }
    expect(runs.map((run) => run.eventsBeforeCommit)).toEqual(Array.from({ length: CONCURRENCY }, () => 0))

    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(1)
    const holds = await activeOrm().em.fork().find(AvailabilityReservation, scope)
    expect(holds.map((hold) => hold.id)).toEqual([winners[0].result.reservationId])
    const wmsRows = await activeOrm().em.fork().find(InventoryReservation, { ...scope, status: 'active' })
    expect(wmsRows.map((row) => row.sourceId)).toEqual([winners[0].sourceId])
    expect(eventsForSource(winners[0].sourceId).map((event) => event.eventId)).toEqual(['availability.reservation.created'])
    expect(eventsNamed('wms.inventory.reserved')).toHaveLength(1)
    for (const loser of losers) {
      expect(eventsForSource(loser.sourceId).map((event) => event.eventId)).toEqual(['availability.shortfall.detected'])
    }
  }, CASE_TIMEOUT_MS)

  it('exhausts the pool when each caller holds its connection and the reserve opens its own transaction instead', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const variant = await seedLastUnit(scope)
    const reserve = reserveHandler()

    const outcomes = await Promise.allSettled(
      Array.from({ length: CONCURRENCY }, () =>
        withCallerTransaction(async () => reserve.execute(reserveInput(scope, variant, randomUUID()), callerCtx(scope))),
      ),
    )

    const failures = outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [errorMessageOf(outcome.reason)] : []))
    expect(failures.length).toBeGreaterThanOrEqual(1)
    for (const message of failures) expect(message).toMatch(/timeout exceeded when trying to connect/)
    const reservedCount = outcomes.filter((outcome) => outcome.status === 'fulfilled' && outcome.value.reserved).length
    expect(reservedCount).toBeLessThanOrEqual(1)
    expect(await reservedQuantity(scope, variant.catalogVariantId)).toBe(reservedCount)
    expect(await activeOrm().em.fork().count(AvailabilityReservation, scope)).toBe(reservedCount)
  }, CASE_TIMEOUT_MS)
})
