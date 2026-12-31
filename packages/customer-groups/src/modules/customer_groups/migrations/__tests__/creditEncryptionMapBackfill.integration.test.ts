import { randomUUID } from 'node:crypto'
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { decryptEntityFieldWithAesGcm, isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { CustomerCreditAccount, CustomerCreditLedgerEntry } from '../../data/entities'
import { Migration20261212123230_customer_groups } from '../Migration20261212123230_customer_groups'
import { Migration20261212123300_customer_groups } from '../Migration20261212123300_customer_groups'
import { Migration20261212123400_customer_groups } from '../Migration20261212123400_customer_groups'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CASE_TIMEOUT_MS = 60_000
const DATABASE_NAME = 'customer_groups_credit_backfill_test'
const DATABASE_USER = 'customer_groups_credit_backfill_test'
const DATABASE_PASSWORD = 'customer_groups_credit_backfill_test'
const ACCOUNT_ENTITY = 'customer_groups:customer_credit_account'
const LEDGER_ENTITY = 'customer_groups:customer_credit_ledger_entry'
const UNRELATED_ENTITY = 'customers:customer_entity'
const HOLD_REASON = 'Past due invoice for Jane Doe'
const LEDGER_NOTE = 'Goodwill credit agreed with Jane Doe'

type MigrationClass =
  | typeof Migration20261212123230_customer_groups
  | typeof Migration20261212123300_customer_groups
  | typeof Migration20261212123400_customer_groups

type MapRow = { entity_id: string; tenant_id: string; organization_id: string; fields_json: Array<{ field: string }> }

async function collectSql(MigrationType: MigrationClass): Promise<string[]> {
  const migration = Object.create(MigrationType.prototype) as InstanceType<MigrationClass>
  const statements: string[] = []
  Object.defineProperty(migration, 'addSql', { value: (sql: string) => statements.push(sql) })
  await migration.up()
  return statements
}

/**
 * Upgrade boundary of the credit encryption-map backfills (spec §8.4, §13 C4) against real
 * PostgreSQL: a scope that already encrypted other entities before the upgrade receives both
 * credit maps exactly once, a scope with encryption disabled is skipped, and credit rows
 * written afterwards for the encrypted scope hold `hold_reason` and `note` as ciphertext at rest.
 */
describeWithPostgres('customer_groups credit encryption-map backfills against real Postgres', () => {
  let postgres: StartedTestContainer | null = null
  let orm: MikroORM | null = null
  const originalEncryptionToggle = process.env.TENANT_DATA_ENCRYPTION
  const tenantId = randomUUID()
  const encryptedOrganizationId = randomUUID()
  const disabledOrganizationId = randomUUID()
  const dek = Buffer.alloc(32, 7).toString('base64')

  function freshEm(): EntityManager {
    if (!orm) throw new Error('[internal] MikroORM is not initialized')
    return orm.em.fork({ clear: true })
  }

  async function runUp(MigrationType: MigrationClass): Promise<void> {
    const em = freshEm()
    for (const sql of await collectSql(MigrationType)) await em.execute(sql)
  }

  async function creditMaps(): Promise<MapRow[]> {
    return freshEm().execute<MapRow[]>(
      `select entity_id, tenant_id, organization_id, fields_json from encryption_maps
        where entity_id in (?, ?) order by entity_id, organization_id`,
      [ACCOUNT_ENTITY, LEDGER_ENTITY],
    )
  }

  async function insertMap(organizationId: string, isActive: boolean): Promise<void> {
    await freshEm().execute(
      `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active, created_at, updated_at)
       values (?, ?, ?, ?, ?::jsonb, ?, now(), now())`,
      [randomUUID(), UNRELATED_ENTITY, tenantId, organizationId, JSON.stringify([{ field: 'description' }]), isActive],
    )
  }

  async function writeCreditRows(organizationId: string): Promise<{ accountId: string; entryId: string }> {
    const em = freshEm()
    const account = em.create(CustomerCreditAccount, {
      organizationId,
      tenantId,
      customerId: randomUUID(),
      currencyCode: 'USD',
      creditLimit: Object.assign(new MoneyColumns(), { amount: '1000', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
      isOnHold: true,
      holdReason: HOLD_REASON,
    })
    em.persist(account)
    await em.flush()
    const entry = em.create(CustomerCreditLedgerEntry, {
      organizationId,
      tenantId,
      creditAccountId: account.id,
      entryType: 'adjust',
      amount: Object.assign(new MoneyColumns(), { amount: '-25.5', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
      sourceType: 'manual',
      idempotencyKey: `adjust:auto:${randomUUID()}`,
      balanceAfter: Object.assign(new MoneyColumns(), { amount: '-25.5', currencyCode: 'USD', currencyDecimalPlaces: 2 }),
      createdByActorType: 'staff_user',
      note: LEDGER_NOTE,
    })
    em.persist(entry)
    await em.flush()
    return { accountId: account.id, entryId: entry.id }
  }

  async function readStoredText(table: string, column: string, id: string): Promise<string> {
    const rows = await freshEm().execute<Array<{ value: string }>>(`select "${column}" as value from "${table}" where id = ?`, [id])
    expect(rows).toHaveLength(1)
    return rows[0].value
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: DATABASE_NAME,
        POSTGRES_USER: DATABASE_USER,
        POSTGRES_PASSWORD: DATABASE_PASSWORD,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      entities: [CustomerCreditAccount, CustomerCreditLedgerEntry, MoneyColumns],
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
    registerEntityIds({
      customer_groups: {
        customer_credit_account: ACCOUNT_ENTITY,
        customer_credit_ledger_entry: LEDGER_ENTITY,
      },
    })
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

  it('seeds both credit maps for a pre-existing encrypted scope and skips a disabled one', async () => {
    await insertMap(encryptedOrganizationId, true)
    await insertMap(disabledOrganizationId, false)

    await runUp(Migration20261212123230_customer_groups)
    await runUp(Migration20261212123300_customer_groups)
    await runUp(Migration20261212123400_customer_groups)

    expect(await creditMaps()).toEqual([
      { entity_id: ACCOUNT_ENTITY, tenant_id: tenantId, organization_id: encryptedOrganizationId, fields_json: [{ field: 'hold_reason' }] },
      { entity_id: LEDGER_ENTITY, tenant_id: tenantId, organization_id: encryptedOrganizationId, fields_json: [{ field: 'note' }] },
    ])
  }, CASE_TIMEOUT_MS)

  it('is idempotent when the backfills run again', async () => {
    const before = await creditMaps()

    await runUp(Migration20261212123300_customer_groups)
    await runUp(Migration20261212123400_customer_groups)

    expect(await creditMaps()).toEqual(before)
  }, CASE_TIMEOUT_MS)

  it('stores hold_reason and note as ciphertext at rest for the backfilled scope', async () => {
    const { accountId, entryId } = await writeCreditRows(encryptedOrganizationId)

    const storedHoldReason = await readStoredText('customer_credit_accounts', 'hold_reason', accountId)
    const storedNote = await readStoredText('customer_credit_ledger_entries', 'note', entryId)

    expect(isEncryptedPayloadShape(storedHoldReason)).toBe(true)
    expect(storedHoldReason).not.toContain('Jane Doe')
    expect(decryptEntityFieldWithAesGcm(storedHoldReason, dek, { tenantId, entityId: ACCOUNT_ENTITY, field: 'hold_reason', recordId: accountId })).toBe(HOLD_REASON)
    expect(isEncryptedPayloadShape(storedNote)).toBe(true)
    expect(storedNote).not.toContain('Jane Doe')
    expect(decryptEntityFieldWithAesGcm(storedNote, dek, { tenantId, entityId: LEDGER_ENTITY, field: 'note', recordId: entryId })).toBe(LEDGER_NOTE)
  }, CASE_TIMEOUT_MS)

  it('leaves the encryption-disabled scope in plaintext', async () => {
    const { accountId, entryId } = await writeCreditRows(disabledOrganizationId)

    expect(await readStoredText('customer_credit_accounts', 'hold_reason', accountId)).toBe(HOLD_REASON)
    expect(await readStoredText('customer_credit_ledger_entries', 'note', entryId)).toBe(LEDGER_NOTE)
  }, CASE_TIMEOUT_MS)
})
