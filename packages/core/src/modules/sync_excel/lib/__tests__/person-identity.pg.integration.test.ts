/** @jest-environment node */

import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import * as customerEntities from '../../../customers/data/entities'
import { CustomerAddress, CustomerEntity } from '../../../customers/data/entities'
import '../../../customers/commands/addresses'
import { Organization, Tenant } from '../../../directory/data/entities'
import { createExternalIdMappingService } from '../../../data_sync/lib/id-mapping'
import { SyncExternalIdMapping } from '../../../integrations/data/entities'
import { ConcurrentPersonCreated, preparePersonIdentity } from '../person-identity'
import { upsertPrimaryAddress } from '../adapters/customers'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn().mockResolvedValue(undefined),
}))

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('sync_excel replay-safe person creation', () => {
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
      entities: [...Object.values(customerEntities), SyncExternalIdMapping, Organization, Tenant],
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

  it.each(['email-only', 'email-and-id'])('serializes competing deliveries of an uncheckpointed %s row with a primary address', async (kind) => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const source = kind === 'email-only' ? { uploadId: randomUUID(), rowNumber: 7 } : 'ext-7'
    const email = 'ada@example.com'
    const create = async () => {
      const tx = orm.em.fork()
      const service = createExternalIdMappingService(orm.em.fork())
      const identity = preparePersonIdentity(service, source, scope, email)
      let created: CustomerEntity | undefined
      try {
        await withAtomicFlush(tx, [async () => {
          await identity.beforeTransactionalWrite(tx)
          created = tx.create(CustomerEntity, { ...scope, kind: 'person', displayName: 'Ada Lovelace', primaryEmail: email })
        }], { transaction: true })
      } catch (error) {
        if (error instanceof ConcurrentPersonCreated) return { id: error.personId, created: false }
        throw error
      }
      return { id: created!.id, created: true }
    }
    const deliveries = await Promise.all([create(), create()])
    expect(deliveries.filter((entry) => entry.created)).toHaveLength(1)
    expect(deliveries[0].id).toBe(deliveries[1].id)
    expect(await create()).toEqual({ id: deliveries[0].id, created: false })
    expect(await orm.em.fork().count(CustomerEntity, scope)).toBe(1)
    expect(await orm.em.fork().count(SyncExternalIdMapping, scope)).toBe(1)

    const fixture = orm.em.fork()
    const tenant = fixture.create(Tenant, { id: scope.tenantId, name: 'Test' })
    fixture.create(Organization, { id: scope.organizationId, tenant, name: 'Test' })
    await fixture.flush()
    let release!: () => void
    const bothCreating = new Promise<void>((resolve) => { release = resolve })
    let arrivals = 0
    const commandContext = {
      auth: null,
      organizationScope: {
        selectedId: scope.organizationId,
        filterIds: [scope.organizationId],
        allowedIds: [scope.organizationId],
        tenantId: scope.tenantId,
      },
      selectedOrganizationId: scope.organizationId,
      organizationIds: [scope.organizationId],
      container: {
        hasRegistration: (name: string) => ['em', 'dataEngine', 'tenantEncryptionService'].includes(name),
        resolve: (name: string) => {
          if (name === 'em') return orm.em.fork()
          if (name === 'dataEngine') return {}
          if (name === 'tenantEncryptionService') return undefined
          throw new Error(`[internal] Unexpected service ${name}`)
        },
      },
      beforeTransactionalWrite: async () => {
        arrivals += 1
        if (arrivals === 2) release()
        await bothCreating
      },
    } as unknown as CommandRuntimeContext
    jest.mocked(emitCrudSideEffects).mockClear()
    await Promise.all(deliveries.map(({ id }) => upsertPrimaryAddress({
      entityId: id,
      scope,
      addressValues: { addressLine1: '123 Main St' },
      commandBus: new CommandBus(),
      commandContext,
      em: orm.em.fork(),
    })))
    expect(arrivals).toBe(3)
    const addresses = await findWithDecryption(orm.em.fork(), CustomerAddress, { ...scope, entity: deliveries[0].id }, {}, scope)
    expect(addresses).toHaveLength(1)
    expect(addresses[0]).toMatchObject({ isPrimary: true, addressLine1: '123 Main St' })
    expect(jest.mocked(emitCrudSideEffects).mock.calls.map(([event]) => event.action).sort()).toEqual(['created', 'updated'])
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
