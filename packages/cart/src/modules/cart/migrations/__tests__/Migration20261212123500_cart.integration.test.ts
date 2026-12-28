/** @jest-environment node */
import { randomBytes, randomUUID } from 'node:crypto'
import { MikroORM, PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { Migration20261212123500_cart } from '../Migration20261212123500_cart'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CART_ENTITY = 'cart:cart'

type Scope = { tenantId: string; organizationId: string }

/**
 * `TC-CART-ENC-01` (spec §4.1, §14, §16a; audit I4): the `cart:cart` encryption-map backfill
 * against PostgreSQL. A tenant that existed before the cart map was declared gets the map with
 * `email` and `note`, a new cart write for that tenant is sealed, and running the migration
 * again changes nothing.
 */
describeWithPostgres('TC-CART-ENC-01 cart encryption-map backfill (PostgreSQL)', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM | undefined
  const previousEncryption = process.env.TENANT_DATA_ENCRYPTION

  function freshEm(): EntityManager {
    if (!orm) throw new Error('[internal] cart encryption backfill test ORM is not initialized')
    return orm.em.fork() as EntityManager
  }

  function encryptionService(em: EntityManager): TenantDataEncryptionService {
    const key = randomBytes(32).toString('base64')
    return new TenantDataEncryptionService(em, {
      kms: {
        isHealthy: () => true,
        getTenantDek: async (tenantId: string) => ({ tenantId, key, fetchedAt: Date.now() }),
        createTenantDek: async (tenantId: string) => ({ tenantId, key, fetchedAt: Date.now() }),
      },
    })
  }

  async function migrateUp(): Promise<void> {
    const migration = Object.create(Migration20261212123500_cart.prototype) as Migration20261212123500_cart
    const statements: string[] = []
    Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
    await migration.up()
    expect(statements).toHaveLength(1)
    const em = freshEm()
    for (const statement of statements) await em.execute(statement)
  }

  async function seedPreExistingTenant(isActive = true): Promise<Scope> {
    const scope: Scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = freshEm()
    for (const organizationId of [null, scope.organizationId]) {
      em.create(EncryptionMap, {
        entityId: 'customers:customer_entity',
        tenantId: scope.tenantId,
        organizationId,
        fieldsJson: [{ field: 'display_name' }],
        isActive,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
    }
    await em.flush()
    return scope
  }

  async function cartMaps(tenantId: string): Promise<Array<{ organizationId: string | null; fields: string[] }>> {
    const maps = await freshEm().find(
      EncryptionMap,
      { entityId: CART_ENTITY, tenantId, deletedAt: null },
      { orderBy: { organizationId: 'ASC' } },
    )
    return maps.map((map) => ({
      organizationId: map.organizationId ?? null,
      fields: (map.fieldsJson ?? []).map((rule) => rule.field).sort(),
    }))
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'cart_enc_test', POSTGRES_USER: 'cart_enc_test', POSTGRES_PASSWORD: 'cart_enc_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .withStartupTimeout(60_000)
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'cart_enc_test',
      user: 'cart_enc_test',
      password: 'cart_enc_test',
      entities: [EncryptionMap],
      contextName: 'cart-encryption-backfill',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    await orm?.close(true)
    await postgres?.stop()
    if (previousEncryption === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEncryption
  })

  it('seeds the cart map for a pre-existing tenant, seals a new cart write, and is a no-op when re-run', async () => {
    const scope = await seedPreExistingTenant()
    const disabledScope = await seedPreExistingTenant(false)
    const payload = { email: 'buyer@example.com', note: 'Leave at the door' }

    const before = await encryptionService(freshEm()).encryptEntityPayload(CART_ENTITY, payload, scope.tenantId, scope.organizationId)
    expect(before.email).toBe(payload.email)
    expect(await cartMaps(scope.tenantId)).toEqual([])

    await migrateUp()

    expect(await cartMaps(scope.tenantId)).toEqual([{ organizationId: null, fields: ['email', 'note'] }])
    expect(await cartMaps(disabledScope.tenantId)).toEqual([])

    const sealed = await encryptionService(freshEm()).encryptEntityPayload(CART_ENTITY, payload, scope.tenantId, scope.organizationId)
    expect(isEncryptedPayloadShape(sealed.email)).toBe(true)
    expect(isEncryptedPayloadShape(sealed.note)).toBe(true)

    const mapRowsBefore = await freshEm().find(EncryptionMap, { entityId: CART_ENTITY, tenantId: scope.tenantId })
    await migrateUp()
    const mapRowsAfter = await freshEm().find(EncryptionMap, { entityId: CART_ENTITY, tenantId: scope.tenantId })
    expect(mapRowsAfter.map((map) => [map.id, map.fieldsJson]).sort()).toEqual(mapRowsBefore.map((map) => [map.id, map.fieldsJson]).sort())
  }, 60_000)

  it('appends the missing field to an existing cart map without touching its other rules', async () => {
    const scope = await seedPreExistingTenant()
    const em = freshEm()
    em.create(EncryptionMap, {
      entityId: CART_ENTITY,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      fieldsJson: [{ field: 'email' }, { field: 'metadata' }],
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    await em.flush()

    await migrateUp()

    const orgMap = (await cartMaps(scope.tenantId)).find((map) => map.organizationId === scope.organizationId)
    expect(orgMap?.fields).toEqual(['email', 'metadata', 'note'])
  }, 60_000)
})
