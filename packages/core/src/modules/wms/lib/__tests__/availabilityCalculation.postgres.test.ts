import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import {
  InventoryBalance, InventoryLot, ProductInventoryProfile, Warehouse, WarehouseLocation, WarehouseZone,
} from '../../data/entities'
import { computeAvailability } from '../availabilityCalculation'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('WMS availability on PostgreSQL', () => {
  it('only counts stock in live warehouses in the balance scope', async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const connection = { dbName: 'availability_test', user: 'availability_test', password: randomUUID() }
    const postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: connection.dbName,
        POSTGRES_USER: connection.user,
        POSTGRES_PASSWORD: connection.password,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    try {
      const orm = await MikroORM.init({
        ...connection,
        driver: PostgreSqlDriver,
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        entities: [InventoryBalance, InventoryLot, ProductInventoryProfile, Warehouse, WarehouseLocation, WarehouseZone],
      })

      try {
        await orm.schema.create()
        const em = orm.em.fork()
        const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
        const catalogProductId = randomUUID()
        const catalogVariantId = randomUUID()
        em.create(ProductInventoryProfile, {
          ...scope, catalogProductId, catalogVariantId, defaultUom: 'pcs', defaultStrategy: 'fifo',
        })

        for (const { code, quantity, warehouseScope, deletedAt } of [
          { code: 'live', quantity: '3', warehouseScope: scope, deletedAt: null },
          { code: 'archived', quantity: '5', warehouseScope: scope, deletedAt: new Date() },
          { code: 'other-organization', quantity: '7', warehouseScope: { ...scope, organizationId: randomUUID() }, deletedAt: null },
          { code: 'other-tenant', quantity: '11', warehouseScope: { ...scope, tenantId: randomUUID() }, deletedAt: null },
        ]) {
          const warehouse = em.create(Warehouse, { ...warehouseScope, name: code, code, deletedAt })
          const location = em.create(WarehouseLocation, { ...warehouseScope, warehouse, code: 'bin', type: 'bin' })
          em.create(InventoryBalance, {
            ...scope, warehouse, location, catalogVariantId,
            quantityOnHand: quantity, quantityReserved: '0', quantityAllocated: '0',
          })
        }
        await em.flush()

        const result = await computeAvailability(em, { resolve: () => { throw new Error('[internal] No policy service') } }, {
          ...scope,
          items: [{ catalogProductId, catalogVariantId, quantity: 4 }],
        })
        expect(result.byItem[`${catalogProductId}:${catalogVariantId}`]).toMatchObject({
          availableQuantity: 3,
          canFulfil: false,
        })
      } finally {
        await orm.close(true)
      }
    } finally {
      await postgres.stop()
    }
  }, 120_000)
})
