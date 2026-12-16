/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import { SqlEntityManager } from '@mikro-orm/sql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import type { TransactionOutcome } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
  WarehouseZone,
} from '../../data/entities'
import { inventoryAdjustSchema, type InventoryImportApplyRowInput } from '../../data/validators'
import { emitWmsEvent } from '../../events'
import { applyInventoryImport } from '../inventoryImportService'
import '../../commands/inventory-actions'

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const CONTENDERS = 3
const CASE_TIMEOUT_MS = 30_000
const TENANT = randomUUID()
const ORG = randomUUID()
const USER_ID = randomUUID()
const WAREHOUSE_ID = randomUUID()
const LOCATION_ID = randomUUID()

function createDeferred() {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((complete) => {
    resolve = complete
  })
  return { promise, resolve }
}

describeWithPostgres('inventory import with a constrained PostgreSQL pool', () => {
  let postgres: StartedTestContainer | null = null
  let orm: MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>> | null = null
  const commandBus = new CommandBus()
  const publishCrudChanges = jest.fn()

  function entityManager(): EntityManager {
    if (!orm) throw new Error('[internal] ORM is not running')
    return orm.em.fork({ disableContextResolution: true })
  }

  async function seedImportRow(rowNumber: number, quantity: number): Promise<InventoryImportApplyRowInput> {
    const catalogVariantId = randomUUID()
    await entityManager().execute(
      'insert into catalog_product_variants (id, organization_id, tenant_id, product_id) values (?, ?, ?, ?)',
      [catalogVariantId, ORG, TENANT, randomUUID()],
    )
    return { rowNumber, warehouseId: WAREHOUSE_ID, locationId: LOCATION_ID, catalogVariantId, quantity, delta: quantity }
  }

  function buildCtx(): CommandRuntimeContext {
    const container = createContainer().register({
      em: asValue(entityManager()),
      commandBus: asValue(commandBus),
      rbacService: asValue({ userHasAllFeatures: async () => true }),
      dataEngine: asValue({
        markOrmEntityChange: jest.fn(),
        flushOrmEntityChanges: async () => undefined,
        createCommandTransactionScope: (transactionalEm: EntityManager) => {
          const pending: unknown[] = []
          return {
            dataEngine: { markOrmEntityChange: (change: unknown) => pending.push(change) },
            async complete(outcome: TransactionOutcome) {
              if (outcome === 'committed') {
                await transactionalEm.execute('select 1')
                publishCrudChanges(pending)
              }
            },
          }
        },
      }),
    })
    return {
      container,
      auth: { sub: USER_ID, tenantId: TENANT, orgId: ORG },
      organizationScope: null,
      selectedOrganizationId: ORG,
      organizationIds: [ORG],
    }
  }

  function apply(importBatchId: string, rows: InventoryImportApplyRowInput[]) {
    return applyInventoryImport(buildCtx(), {
      organizationId: ORG,
      tenantId: TENANT,
      importBatchId,
      reason: 'Opening stock',
      mode: 'additive',
      performedBy: USER_ID,
      rows,
    })
  }

  async function onHand(catalogVariantId: string): Promise<number> {
    const balance = await entityManager().findOne(InventoryBalance, {
      organizationId: ORG,
      tenantId: TENANT,
      catalogVariantId,
    })
    return Number(balance?.quantityOnHand ?? 0)
  }

  async function movementCount(importBatchId: string): Promise<number> {
    const [result] = await entityManager().execute<Array<{ count: number }>>(
      `select count(*)::int as count
       from wms_inventory_movements
       where organization_id = ? and tenant_id = ? and deleted_at is null
         and lower(metadata->>'importBatchId') = ?`,
      [ORG, TENANT, importBatchId.toLowerCase()],
    )
    return result.count
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    class LoopbackPostgres extends GenericContainer {
      protected override async beforeContainerCreated(): Promise<void> {
        this.hostConfig.PortBindings = { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }] }
      }
    }
    const database = 'wms_import_row_pool_test'
    const username = 'wms_import_test'
    const password = randomUUID()
    postgres = await new LoopbackPostgres('postgres:16')
      .withEnvironment({ POSTGRES_DB: database, POSTGRES_USER: username, POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: database,
      user: username,
      password,
      entities: [
        Warehouse,
        WarehouseZone,
        WarehouseLocation,
        InventoryLot,
        InventoryBalance,
        InventoryMovement,
        ProductInventoryProfile,
      ],
      debug: false,
      pool: { min: 0, max: CONTENDERS },
      driverOptions: { connectionTimeoutMillis: 5000 },
    })
    await orm.schema.create()
    const em = entityManager()
    await em.execute(`
      create table catalog_product_variants (
        id uuid primary key,
        organization_id uuid not null,
        tenant_id uuid not null,
        product_id uuid not null,
        deleted_at timestamptz
      )
    `)
    const warehouse = em.create(Warehouse, {
      id: WAREHOUSE_ID,
      organizationId: ORG,
      tenantId: TENANT,
      name: 'Import warehouse',
      code: 'WMS-IMPORT',
    })
    em.persist(warehouse)
    em.persist(em.create(WarehouseLocation, {
      id: LOCATION_ID,
      organizationId: ORG,
      tenantId: TENANT,
      warehouse,
      code: 'BIN-IMPORT',
      type: 'bin',
    }))
    await em.flush()
  }, 120_000)

  beforeEach(() => {
    jest.mocked(emitWmsEvent).mockClear()
    publishCrudChanges.mockClear()
  })

  afterEach(() => {
    registerCommandInterceptors([])
    jest.restoreAllMocks()
  })

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  it('lets overlapping requests retry the lock and publishes one committed adjustment', async () => {
    const batch = randomUUID()
    const row = await seedImportRow(1, 5)
    const releaseWinner = createDeferred()
    const contention = createDeferred()
    let winnerHeld = false
    const originalExecute = SqlEntityManager.prototype.execute
    jest.spyOn(SqlEntityManager.prototype, 'execute').mockImplementation(async function (
      this: EntityManager,
      query: Parameters<typeof originalExecute>[0],
      ...parameters: unknown[]
    ) {
      const result = await (originalExecute as (...args: unknown[]) => Promise<unknown>).call(this, query, ...parameters)
      if (typeof query === 'string' && query.includes('pg_try_advisory_xact_lock')) {
        const [attempt] = result as Array<{ locked: boolean }>
        if (!attempt.locked) {
          contention.resolve()
        } else if (!winnerHeld) {
          winnerHeld = true
          await releaseWinner.promise
        }
      }
      return result
    } as never)

    const releaseDeadline = setTimeout(releaseWinner.resolve, 5000)
    const racing = Promise.all(Array.from({ length: CONTENDERS }, () => apply(batch, [row])))
    let winnerWasStillPending = false
    try {
      winnerWasStillPending = await Promise.race([contention.promise.then(() => true), racing.then(() => false)])
      expect(emitWmsEvent).not.toHaveBeenCalled()
      expect(publishCrudChanges).not.toHaveBeenCalled()
    } finally {
      clearTimeout(releaseDeadline)
      releaseWinner.resolve()
    }
    const results = await racing

    expect(winnerWasStillPending).toBe(true)
    const movementIds = new Set(results.map((result) => result.rows[0].movementId))
    expect(movementIds.size).toBe(1)
    expect(results.map((result) => result.summary)).toEqual(
      Array.from({ length: CONTENDERS }, () => ({ applied: 1, skipped: 0, failed: 0 })),
    )
    await expect(movementCount(batch)).resolves.toBe(1)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(5)
    expect(publishCrudChanges).toHaveBeenCalledTimes(1)
    expect(publishCrudChanges.mock.calls[0][0]).toHaveLength(2)
    expect(emitWmsEvent).toHaveBeenCalledTimes(1)
    expect(emitWmsEvent).toHaveBeenCalledWith(
      'wms.inventory.adjusted',
      expect.objectContaining({ movementId: results[0].rows[0].movementId }),
      { tenantId: TENANT, organizationId: ORG },
    )
  }, CASE_TIMEOUT_MS)

  it('rolls back a failed row and resumes the remainder of the batch exactly once', async () => {
    const batch = randomUUID()
    const first = await seedImportRow(1, 5)
    const second = await seedImportRow(2, 7)
    const originalExecute = CommandBus.prototype.execute
    let completed = 0
    const commandSpy = jest.spyOn(CommandBus.prototype, 'execute').mockImplementation(async function (
      this: CommandBus,
      commandId: string,
      options: Parameters<typeof originalExecute>[1],
    ) {
      const result = await originalExecute.call(this, commandId, options)
      completed += 1
      if (completed === 2) throw new Error('[internal] Simulated failure before the second row commits')
      return result
    } as typeof originalExecute)

    await expect(apply(batch, [first, second])).rejects.toMatchObject({
      status: 409,
      body: { error: 'import_apply_partial_failure', summary: { applied: 1, skipped: 0, failed: 1 } },
    })
    await expect(movementCount(batch)).resolves.toBe(1)
    await expect(onHand(first.catalogVariantId)).resolves.toBe(5)
    await expect(onHand(second.catalogVariantId)).resolves.toBe(0)
    expect(publishCrudChanges).toHaveBeenCalledTimes(1)
    expect(emitWmsEvent).toHaveBeenCalledTimes(1)

    commandSpy.mockRestore()
    const retry = await apply(batch, [first, second])
    expect(retry.summary).toEqual({ applied: 2, skipped: 0, failed: 0 })
    expect(emitWmsEvent).toHaveBeenNthCalledWith(
      1, 'wms.inventory.adjusted', expect.objectContaining({ movementId: retry.rows[0].movementId }),
      { tenantId: TENANT, organizationId: ORG },
    )
    expect(emitWmsEvent).toHaveBeenCalledTimes(2)
    expect(publishCrudChanges).toHaveBeenCalledTimes(2)
    await expect(movementCount(batch)).resolves.toBe(2)
    await expect(onHand(first.catalogVariantId)).resolves.toBe(5)
    await expect(onHand(second.catalogVariantId)).resolves.toBe(7)
  }, CASE_TIMEOUT_MS)

  it('replays a pre-upgrade movement with a random reference and a differently cased batch id', async () => {
    const batch = randomUUID()
    const first = await seedImportRow(1, 2)
    const second = await seedImportRow(2, 4)
    const legacy = await commandBus.execute<unknown, { movementId: string }>('wms.inventory.adjust', {
      input: {
        organizationId: ORG,
        tenantId: TENANT,
        warehouseId: WAREHOUSE_ID,
        locationId: LOCATION_ID,
        catalogVariantId: first.catalogVariantId,
        performedBy: USER_ID,
        delta: first.delta,
        reason: 'Opening stock',
        referenceType: 'manual',
        referenceId: randomUUID(),
        metadata: {
          source: 'csv_import',
          importBatchId: batch.toUpperCase(),
          importRowNumber: first.rowNumber,
          csvImportSubmittedRowFingerprint: 'ignored on a normal adjustment',
        },
      },
      ctx: buildCtx(),
    })
    const result = await apply(batch, [first, second])

    expect(result.summary).toEqual({ applied: 2, skipped: 0, failed: 0 })
    expect(result.rows[0].movementId).toBe(legacy.result.movementId)
    await expect(movementCount(batch)).resolves.toBe(2)
    await expect(onHand(first.catalogVariantId)).resolves.toBe(2)
    await expect(onHand(second.catalogVariantId)).resolves.toBe(4)
  }, CASE_TIMEOUT_MS)

  it('replays the submitted row after a command interceptor rewrites the adjustment', async () => {
    const batch = randomUUID()
    const row = await seedImportRow(1, 5)
    const rewrittenReferenceId = randomUUID()
    const beforeExecute = jest.fn((input: unknown) => {
      const adjustment = inventoryAdjustSchema.parse(input)
      return {
        modifiedInput: {
          delta: adjustment.delta + 2,
          referenceType: 'po',
          referenceId: rewrittenReferenceId,
          metadata: {
            ...adjustment.metadata,
            importBatchId: rewrittenReferenceId,
            importRowNumber: 12,
            csvImportSubmittedRowFingerprint: 'rewritten',
            extraUnits: 2,
          },
        },
      }
    })
    registerCommandInterceptors([{
      moduleId: 'wms',
      interceptors: [{
        id: 'wms.test.adjust-import-quantity',
        targetCommand: 'wms.inventory.adjust',
        beforeExecute,
      }],
    }])

    const initial = await apply(batch, [row])
    expect(initial.summary).toEqual({ applied: 1, skipped: 0, failed: 0 })
    const movement = await entityManager().findOneOrFail(InventoryMovement, { id: initial.rows[0].movementId })
    expect(Number(movement.quantity)).toBe(7)
    expect(movement.referenceType).toBe('manual')
    expect(movement.referenceId).not.toBe(rewrittenReferenceId)
    expect(movement.metadata).toMatchObject({
      source: 'csv_import',
      importBatchId: batch,
      importRowNumber: 1,
      extraUnits: 2,
    })

    const retry = await apply(batch, [row])
    expect(retry.rows).toEqual(initial.rows)
    await expect(apply(batch, [{ ...row, quantity: 7, delta: 7 }])).rejects.toMatchObject({
      status: 409,
      body: { rows: [{ rowNumber: 1, status: 'failed', error: 'import_row_replay_mismatch' }] },
    })
    expect(beforeExecute).toHaveBeenCalledTimes(1)
    await expect(movementCount(batch)).resolves.toBe(1)
    await expect(onHand(row.catalogVariantId)).resolves.toBe(7)
    expect(publishCrudChanges).toHaveBeenCalledTimes(1)
    expect(emitWmsEvent).toHaveBeenCalledTimes(1)
  }, CASE_TIMEOUT_MS)
})
