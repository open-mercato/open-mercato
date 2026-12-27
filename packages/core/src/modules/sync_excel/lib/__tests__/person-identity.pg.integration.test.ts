/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import * as customerEntities from '../../../customers/data/entities'
import { CustomerEntity } from '../../../customers/data/entities'
import { createExternalIdMappingService } from '../../../data_sync/lib/id-mapping'
import { SyncExternalIdMapping } from '../../../integrations/data/entities'
import { preparePersonIdentity } from '../person-identity'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('sync_excel external ID only person creation', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'person_identity', POSTGRES_USER: 'person_identity', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'person_identity',
      user: 'person_identity',
      password,
      entities: [...Object.values(customerEntities), SyncExternalIdMapping],
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
  })

  it('rolls mapping and person back together and recovers the committed ID before a lost command acknowledgement', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const service = createExternalIdMappingService(orm.em.fork())
    const lookup = () => service.lookupLocalId('sync_excel', 'customers.person', 'ext-a', scope)
    const create = async (afterFlush?: () => void) => {
      const tx = orm.em.fork()
      const identity = preparePersonIdentity(service, 'ext-a', scope)
      await withAtomicFlush(tx, [
        async () => {
          await identity.beforeTransactionalWrite(tx)
          tx.create(CustomerEntity, { ...scope, kind: 'person', displayName: 'Ada Lovelace' })
        },
        () => afterFlush?.(),
      ], { transaction: true })
      throw new Error('lost acknowledgement')
    }

    await expect(create(() => { throw new Error('customer command failed') })).rejects.toThrow('customer command failed')
    expect(await lookup()).toBeNull()
    expect(await orm.em.fork().count(CustomerEntity, scope)).toBe(0)

    const store = jest.spyOn(service, 'storeExternalIdMapping')
    store.mockRejectedValueOnce(new Error('mapping unavailable'))
    await expect(create()).rejects.toThrow('mapping unavailable')
    expect(await orm.em.fork().count(CustomerEntity, scope)).toBe(0)

    await expect(create()).rejects.toThrow('lost acknowledgement')
    const recoveredId = await lookup()
    expect(recoveredId).toBeTruthy()
    expect(await orm.em.fork().count(CustomerEntity, { ...scope, id: recoveredId! })).toBe(1)
    await expect(create()).rejects.toThrow()
    expect(await orm.em.fork().count(CustomerEntity, scope)).toBe(1)
    expect(await lookup()).toBe(recoveredId)
  })

  it('leaves concurrent person creation in a different transaction and organization untouched', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const otherScope = { ...scope, organizationId: randomUUID() }
    const service = createExternalIdMappingService(orm.em.fork())
    const identity = preparePersonIdentity(service, 'ext-b', scope)
    const tx = orm.em.fork()
    await withAtomicFlush(tx, [async () => {
      await identity.beforeTransactionalWrite(tx)
      const other = orm.em.fork()
      other.create(CustomerEntity, { ...otherScope, kind: 'person', displayName: 'Other' })
      await other.flush()
      tx.create(CustomerEntity, { ...scope, kind: 'person', displayName: 'Ben' })
    }], { transaction: true })
    const personId = await service.lookupLocalId('sync_excel', 'customers.person', 'ext-b', scope)
    expect(identity.isRecorded(personId!)).toBe(true)
    expect(await orm.em.fork().count(CustomerEntity, { ...scope, id: personId! })).toBe(1)
    expect(await service.lookupLocalId('sync_excel', 'customers.person', 'ext-b', otherScope)).toBeNull()
  })
})
