import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { decryptEntityFieldWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { CustomerPurchaseApproval } from '../../data/entities'
import { Migration20261216091805_customer_groups } from '../Migration20261216091805_customer_groups'
import { Migration20261216091900_customer_groups } from '../Migration20261216091900_customer_groups'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CASE_TIMEOUT_MS = 60_000
const DATABASE_NAME = 'customer_groups_approval_backfill_test'
const DATABASE_USER = 'customer_groups_approval_backfill_test'
const DATABASE_PASSWORD = 'customer_groups_approval_backfill_test'
const APPROVAL_ENTITY = 'customer_groups:customer_purchase_approval'
const UNRELATED_ENTITY = 'customers:customer_entity'
const BUYER_NOTE = 'Approved for Jane Doe'
const MERCHANT_NOTE = 'Rejected: Jane Doe is over budget'

type MigrationClass = typeof Migration20261216091805_customer_groups | typeof Migration20261216091900_customer_groups

type MapRow = { entity_id: string; tenant_id: string; organization_id: string; fields_json: Array<{ field: string }> }

async function collectSql(MigrationType: MigrationClass, direction: 'up' | 'down' = 'up'): Promise<string[]> {
  const migration = Object.create(MigrationType.prototype) as InstanceType<MigrationClass>
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration[direction]()
  return statements
}

/**
 * Upgrade boundary of the approval encryption-map backfill (spec §8.4, §13 C4, R13) against
 * real PostgreSQL: a scope that already encrypted other entities before the upgrade receives
 * the decision-note map exactly once, a disabled scope is skipped, and notes written
 * afterwards are ciphertext at rest. The schema migration also runs down and up again.
 */
describeWithPostgres('customer_groups approval encryption-map backfill against real Postgres', () => {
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

  async function run(MigrationType: MigrationClass, direction: 'up' | 'down' = 'up'): Promise<void> {
    const em = freshEm()
    for (const sql of await collectSql(MigrationType, direction)) await em.execute(sql)
  }

  async function approvalMaps(): Promise<MapRow[]> {
    return freshEm().execute<MapRow[]>(
      `select entity_id, tenant_id, organization_id, fields_json from encryption_maps where entity_id = ? order by organization_id`,
      [APPROVAL_ENTITY],
    )
  }

  async function insertMap(organizationId: string, isActive: boolean): Promise<void> {
    await freshEm().execute(
      `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
       values (?, ?, ?, ?, ?::jsonb, ?, now(), now())`,
      [randomUUID(), UNRELATED_ENTITY, tenantId, organizationId, JSON.stringify([{ field: 'description' }]), isActive],
    )
  }

  async function writeDecidedApproval(organizationId: string): Promise<string> {
    const em = freshEm()
    const approval = em.create(CustomerPurchaseApproval, {
      organizationId,
      tenantId,
      customerId: randomUUID(),
      requestedByActorType: 'customer_user',
      requestedByActorId: randomUUID(),
      subjectType: 'cart',
      subjectId: randomUUID(),
      amountGross: Object.assign(new MoneyColumns(), { amount: '10.125', currencyCode: 'KWD', currencyDecimalPlaces: 3 }),
      approvalPolicy: 'both',
      status: 'rejected',
      buyerDecision: 'approved',
      buyerDecidedByActorType: 'customer_user',
      buyerDecidedByActorId: randomUUID(),
      buyerDecidedAt: new Date(),
      buyerDecisionNote: BUYER_NOTE,
      merchantDecision: 'rejected',
      merchantDecidedByActorType: 'staff_user',
      merchantDecidedByActorId: randomUUID(),
      merchantDecidedAt: new Date(),
      merchantDecisionNote: MERCHANT_NOTE,
      decidedAt: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    em.persist(approval)
    await em.flush()
    return approval.id
  }

  async function readNotes(id: string): Promise<{ buyer: string; merchant: string; amount: string }> {
    const rows = await freshEm().execute<Array<{ buyer: string; merchant: string; amount: string }>>(
      `select buyer_decision_note as buyer, merchant_decision_note as merchant, amount_gross_amount::text as amount
         from customer_purchase_approvals where id = ?`,
      [id],
    )
    expect(rows).toHaveLength(1)
    return rows[0]
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: DATABASE_NAME, POSTGRES_USER: DATABASE_USER, POSTGRES_PASSWORD: DATABASE_PASSWORD })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      entities: [CustomerPurchaseApproval, MoneyColumns],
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
    registerEntityIds({ customer_groups: { customer_purchase_approval: APPROVAL_ENTITY } })
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const service = new TenantDataEncryptionService(orm.em as never, {
      kms: {
        isHealthy: () => true,
        getTenantDek: async (requestedTenantId: string) => (requestedTenantId === tenantId ? { tenantId, key: dek, fetchedAt: Date.now() } : null),
        createTenantDek: async () => null,
      },
      isolatedKeyCache: true,
    })
    registerTenantEncryptionSubscriber(orm.em, service)
  }, CASE_TIMEOUT_MS)

  afterAll(async () => {
    if (originalEncryptionToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalEncryptionToggle
    await Promise.allSettled([orm?.close(true)])
    await Promise.allSettled([postgres?.stop()])
  })

  it('runs the schema migration up, down and up again', async () => {
    await run(Migration20261216091805_customer_groups)
    await run(Migration20261216091805_customer_groups, 'down')
    const afterDown = await freshEm().execute<Array<{ name: string | null }>>(`select to_regclass('customer_purchase_approvals')::text as name`)
    expect(afterDown[0].name).toBeNull()
    await run(Migration20261216091805_customer_groups)
    const columns = await freshEm().execute<Array<{ count: string }>>(
      `select count(*)::text as count from information_schema.columns where table_name = 'customer_purchase_approvals'`,
    )
    expect(columns[0].count).toBe('28')
  }, CASE_TIMEOUT_MS)

  it('seeds the decision-note map for a pre-existing encrypted scope only, once', async () => {
    await insertMap(encryptedOrganizationId, true)
    await insertMap(disabledOrganizationId, false)

    await run(Migration20261216091900_customer_groups)
    const seeded = await approvalMaps()
    await run(Migration20261216091900_customer_groups)

    expect(seeded).toEqual([
      {
        entity_id: APPROVAL_ENTITY,
        tenant_id: tenantId,
        organization_id: encryptedOrganizationId,
        fields_json: [{ field: 'buyer_decision_note' }, { field: 'merchant_decision_note' }],
      },
    ])
    expect(await approvalMaps()).toEqual(seeded)
  }, CASE_TIMEOUT_MS)

  it('stores both decision notes as ciphertext at rest for the backfilled scope and keeps the amount exact', async () => {
    const id = await writeDecidedApproval(encryptedOrganizationId)
    const stored = await readNotes(id)

    for (const [field, value, plain] of [
      ['buyer_decision_note', stored.buyer, BUYER_NOTE],
      ['merchant_decision_note', stored.merchant, MERCHANT_NOTE],
    ] as const) {
      expect(isEncryptedPayloadShape(value)).toBe(true)
      expect(value).not.toContain('Jane Doe')
      expect(decryptEntityFieldWithAesGcm(value, dek, { tenantId, entityId: APPROVAL_ENTITY, field, recordId: id })).toBe(plain)
    }
    expect(stored.amount).toBe('10.125')
  }, CASE_TIMEOUT_MS)

  it('leaves the encryption-disabled scope in plaintext', async () => {
    const stored = await readNotes(await writeDecidedApproval(disabledOrganizationId))
    expect(stored.buyer).toBe(BUYER_NOTE)
    expect(stored.merchant).toBe(MERCHANT_NOTE)
  }, CASE_TIMEOUT_MS)
})
