import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { createPgVectorStoreAdapter } from '@open-mercato/vector-store-pgvector'
import { buildVectorStoreConformanceCases } from '../vector/provider/conformance'
import {
  provisionPgVectorStorage,
  resolvePgVectorStorage,
} from '../vector/drivers/pgvector/storage'
import type { VectorDriver } from '../vector/types'

const pgUrl = process.env.OM_SEARCH_PGVECTOR_TEST_URL
const describePg = pgUrl ? describe : describe.skip

describePg('@open-mercato/vector-store-pgvector real PostgreSQL conformance', () => {
  const schemaName = `pgv_conf_${randomBytes(6).toString('hex')}`
  const adminPool = pgUrl ? new Pool({ connectionString: pgUrl, max: 2 }) : null
  const dimension = 8

  const suite = buildVectorStoreConformanceCases({
    name: 'open-mercato/pgvector',
    dimension,
    supportsRemoveOrphans: true,
    createDriver: async () => {
      if (!pgUrl || !adminPool) throw new Error('OM_SEARCH_PGVECTOR_TEST_URL is required')
      await adminPool.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`)
      const storage = resolvePgVectorStorage({
        schema: schemaName,
        tableName: 'vectors',
        migrationsTable: 'vectors_migrations',
        dimension,
      })
      const driverPool = new Pool({ connectionString: pgUrl, max: 4 })
      const adapter = createPgVectorStoreAdapter({
        pool: driverPool as never,
        ownsPool: true,
        storage: {
          schema: storage.schema,
          tableName: storage.tableName,
          tableIdent: storage.tableIdent,
          migrationsIdent: storage.migrationsIdent,
          dimension: storage.dimension,
          distanceMetric: storage.distanceMetric,
        },
        provisionStorage: async (client) => {
          await provisionPgVectorStorage(client as never, storage)
        },
      })
      return adapter as unknown as VectorDriver
    },
    destroyDriver: async (driver) => {
      await driver.close?.()
      if (adminPool) {
        await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
        await adminPool.end()
      }
    },
  })

  beforeAll(async () => {
    await suite.setup()
  }, 30_000)

  afterAll(async () => {
    await suite.teardown()
  }, 30_000)

  for (const testCase of suite.cases) {
    it(testCase.name, async () => {
      await testCase.run()
    }, 30_000)
  }
})
