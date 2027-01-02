import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { decryptEntityFieldWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { CheckoutSession, CheckoutSessionEvent } from '../../data/entities'
import { Migration20261214172825_checkout } from '../Migration20261214172825_checkout'
import { Migration20261214172900_checkout } from '../Migration20261214172900_checkout'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CASE_TIMEOUT_MS = 60_000
const DATABASE = 'checkout_session_backfill_test'
const SESSION_ENTITY = 'checkout:checkout_session'
const UNRELATED_ENTITY = 'checkout:checkout_transaction'
const EMAIL = 'jane.doe@example.com'
const PHONE = '+48 600 700 800'
const ADDRESS = { name: 'Jane Doe', addressLine1: 'Main St 1', city: 'Warsaw', postalCode: '00-001', country: 'PL' }

type MigrationClass = typeof Migration20261214172825_checkout | typeof Migration20261214172900_checkout
type MapRow = { entity_id: string; tenant_id: string; organization_id: string; fields_json: Array<{ field: string }> }

async function collectSql(MigrationType: MigrationClass): Promise<string[]> {
  const migration = Object.create(MigrationType.prototype) as InstanceType<MigrationClass>
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration.up()
  return statements
}

/**
 * The upgrade boundary of the checkout session encryption-map backfill (§13, R-1, #8893) against
 * real PostgreSQL: a scope that already encrypted other entities receives the session map once,
 * a rerun changes nothing, a scope with encryption disabled is skipped, and a session written
 * after the backfill holds its e-mail, phone and both addresses as ciphertext at rest.
 */
describeWithPostgres('checkout session encryption-map backfill against real Postgres', () => {
  let postgres: StartedTestContainer | null = null
  let orm: MikroORM | null = null
  const originalEncryptionToggle = process.env.TENANT_DATA_ENCRYPTION
  const tenantId = randomUUID()
  const encryptedOrganizationId = randomUUID()
  const disabledOrganizationId = randomUUID()
  const dek = Buffer.alloc(32, 9).toString('base64')

  function freshEm(): EntityManager {
    if (!orm) throw new Error('[internal] MikroORM is not initialized')
    return orm.em.fork({ clear: true })
  }

  async function runUp(MigrationType: MigrationClass): Promise<void> {
    const em = freshEm()
    for (const sql of await collectSql(MigrationType)) await em.execute(sql)
  }

  async function sessionMaps(): Promise<MapRow[]> {
    return freshEm().execute<MapRow[]>(
      `select entity_id, tenant_id, organization_id, fields_json from encryption_maps
        where entity_id = ? order by organization_id`,
      [SESSION_ENTITY],
    )
  }

  async function insertMap(organizationId: string, isActive: boolean): Promise<void> {
    await freshEm().execute(
      `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
       values (?, ?, ?, ?, ?::jsonb, ?, now(), now())`,
      [randomUUID(), UNRELATED_ENTITY, tenantId, organizationId, JSON.stringify([{ field: 'email' }]), isActive],
    )
  }

  async function writeSession(organizationId: string): Promise<string> {
    const em = freshEm()
    const session = em.create(CheckoutSession, {
      tenantId,
      organizationId,
      tokenHash: randomUUID(),
      cartId: randomUUID(),
      channel: 'api',
      currencyCode: 'EUR',
      locale: 'en',
      email: EMAIL,
      phone: PHONE,
      shippingAddress: ADDRESS,
      billingAddress: ADDRESS,
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    em.persist(session)
    await em.flush()
    return session.id
  }

  async function readStored(id: string): Promise<Record<'email' | 'phone' | 'shipping' | 'billing', string>> {
    const rows = await freshEm().execute<Array<Record<'email' | 'phone' | 'shipping' | 'billing', string>>>(
      `select email, phone, shipping_address #>> '{}' as shipping, billing_address #>> '{}' as billing
         from checkout_sessions where id = ?`,
      [id],
    )
    expect(rows).toHaveLength(1)
    return rows[0]
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DATABASE, POSTGRES_USER: DATABASE, POSTGRES_PASSWORD: DATABASE })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(110_000)
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE,
      user: DATABASE,
      password: DATABASE,
      entities: [CheckoutSession, CheckoutSessionEvent],
      allowGlobalContext: true,
    })
    await orm.em.execute(`create table encryption_maps (
      id uuid primary key,
      entity_id text not null,
      tenant_id uuid null,
      organization_id uuid null,
      fields_json jsonb null,
      is_active boolean not null default true,
      created_at timestamptz not null,
      updated_at timestamptz not null,
      deleted_at timestamptz null
    )`)
    await runUp(Migration20261214172825_checkout)
    registerEntityIds({ checkout: { checkout_session: SESSION_ENTITY } })
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const service = new TenantDataEncryptionService(orm.em as never, {
      kms: {
        isHealthy: () => true,
        getTenantDek: async (requestedTenantId: string) =>
          (requestedTenantId === tenantId ? { tenantId, key: dek, fetchedAt: Date.now() } : null),
        createTenantDek: async () => null,
      },
      isolatedKeyCache: true,
    })
    registerTenantEncryptionSubscriber(orm.em, service)
  }, 120_000)

  afterAll(async () => {
    if (originalEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryptionToggle
    await Promise.allSettled([orm?.close(true)])
    await Promise.allSettled([postgres?.stop()])
  }, 120_000)

  it('seeds the session map once for a pre-existing encrypted scope and skips a disabled one', async () => {
    await insertMap(encryptedOrganizationId, true)
    await insertMap(disabledOrganizationId, false)

    await runUp(Migration20261214172900_checkout)

    expect(await sessionMaps()).toEqual([
      {
        entity_id: SESSION_ENTITY,
        tenant_id: tenantId,
        organization_id: encryptedOrganizationId,
        fields_json: [{ field: 'email' }, { field: 'phone' }, { field: 'shipping_address' }, { field: 'billing_address' }],
      },
    ])
  }, CASE_TIMEOUT_MS)

  it('is a no-op when it runs again', async () => {
    const before = await sessionMaps()
    await runUp(Migration20261214172900_checkout)
    expect(await sessionMaps()).toEqual(before)
  }, CASE_TIMEOUT_MS)

  it('stores e-mail, phone and both addresses as ciphertext for the backfilled scope', async () => {
    const sessionId = await writeSession(encryptedOrganizationId)
    const stored = await readStored(sessionId)

    for (const value of Object.values(stored)) {
      expect(isEncryptedPayloadShape(value)).toBe(true)
      expect(value).not.toContain('Jane')
      expect(value).not.toContain('example.com')
    }
    const open = (field: string, value: string) =>
      decryptEntityFieldWithAesGcm(value, dek, { tenantId, entityId: 'checkout:checkout_session', field, recordId: sessionId })
    expect(open('email', stored.email)).toBe(EMAIL)
    expect(open('phone', stored.phone)).toBe(PHONE)
    expect(JSON.parse(open('shipping_address', stored.shipping) ?? 'null')).toEqual(ADDRESS)
    expect(JSON.parse(open('billing_address', stored.billing) ?? 'null')).toEqual(ADDRESS)
  }, CASE_TIMEOUT_MS)

  it('leaves the encryption-disabled scope in plaintext', async () => {
    const stored = await readStored(await writeSession(disabledOrganizationId))
    expect(stored.email).toBe(EMAIL)
    expect(stored.phone).toBe(PHONE)
    expect(JSON.parse(stored.shipping)).toEqual(ADDRESS)
  }, CASE_TIMEOUT_MS)
})
