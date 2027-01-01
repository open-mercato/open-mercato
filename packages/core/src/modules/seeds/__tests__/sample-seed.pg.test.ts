/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { CustomerAddress, CustomerEntity } from '@open-mercato/core/modules/customers/data/entities'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { loadSeedDocument } from '@open-mercato/shared/lib/seed/loader'
import { seedDocumentSchema } from '@open-mercato/shared/lib/seed/types'
import sample from '../examples/sample-seed.json'

const testWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? test : test.skip

testWithPostgres('the sample rolls back a preview and seeds one address on repeated imports', async () => {
  const { GenericContainer, Wait } = await import('testcontainers')
  const password = randomUUID()
  const postgres = await new GenericContainer('postgres:16')
    .withEnvironment({ POSTGRES_PASSWORD: password })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start()
  const previous = getEntityIds(false)
  try {
    registerEntityIds({ customers: { customer_entity: 'customers:customer_entity', customer_address: 'customers:customer_address' } })
    const orm = await MikroORM.init({
      driver: PostgreSqlDriver, entities: [CustomerEntity, CustomerAddress],
      host: postgres.getHost(), port: postgres.getMappedPort(5432), dbName: 'postgres', user: 'postgres', password,
    })
    try {
      await orm.schema.create()
      const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
      const document = seedDocumentSchema.parse(sample)
      const load = (dryRun = false) => loadSeedDocument(orm.em.fork(), document, scope, { dryRun })
      expect(await load(true)).toEqual({ created: 2, skipped: 0, total: 2 })
      expect(await orm.em.fork().count(CustomerEntity, scope)).toBe(0)
      expect(await load()).toEqual({ created: 2, skipped: 0, total: 2 })
      expect(await load()).toEqual({ created: 0, skipped: 2, total: 2 })
      expect(await orm.em.fork().count(CustomerAddress, { ...scope, entity: sample.records[0].data.id })).toBe(1)
    } finally {
      await orm.close(true)
    }
  } finally {
    registerEntityIds(previous)
    await postgres.stop()
  }
}, 180_000)
