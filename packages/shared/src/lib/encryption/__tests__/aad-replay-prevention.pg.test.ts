import { randomUUID } from 'node:crypto'
import { EntitySchema } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import {
  encryptWithAesGcm,
  isEncryptedPayloadShape,
  parseEncryptedPayload,
  TenantDataEncryptionErrorCode,
} from '../aes'
import { registerEntityIds } from '../entityIds'
import { findOneWithDecryption } from '../find'
import type { KmsService, TenantDek } from '../kms'
import { registerTenantEncryptionSubscriber } from '../subscriber'
import { TenantDataEncryptionService } from '../tenantDataEncryptionService'

const describePostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describePostgres('PostgreSQL integration: AAD-bound encryption & ciphertext replay prevention (#14953)', () => {
  const originalToggle = process.env.TENANT_DATA_ENCRYPTION
  const tenantId = randomUUID()
  const orgA = randomUUID()
  const orgB = randomUUID()
  const tenantKey = Buffer.alloc(32, 83).toString('base64')
  const companyEntityId = 'customers:replay_test_company'
  const portalUserEntityId = 'customer_accounts:replay_test_portal_user'

  const CompanyEntity = new EntitySchema({
    name: 'ReplayTestCompany',
    tableName: 'replay_test_companies',
    properties: {
      id: { type: 'uuid', primary: true, defaultRaw: 'gen_random_uuid()' },
      tenantId: { type: 'uuid', fieldName: 'tenant_id' },
      organizationId: { type: 'uuid', fieldName: 'organization_id' },
      displayName: { type: 'text', fieldName: 'display_name' },
      description: { type: 'text', fieldName: 'description', nullable: true },
    },
  })

  const PortalUserEntity = new EntitySchema({
    name: 'ReplayTestPortalUser',
    tableName: 'replay_test_portal_users',
    properties: {
      id: { type: 'uuid', primary: true, defaultRaw: 'gen_random_uuid()' },
      tenantId: { type: 'uuid', fieldName: 'tenant_id' },
      organizationId: { type: 'uuid', fieldName: 'organization_id' },
      displayName: { type: 'text', fieldName: 'display_name' },
    },
  })

  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>> | undefined
  let encryptionService: TenantDataEncryptionService

  const kms: KmsService = {
    isHealthy: () => true,
    async getTenantDek(keyId: string): Promise<TenantDek | null> {
      if (keyId !== tenantId) return null
      return { tenantId: keyId, key: tenantKey, fetchedAt: Date.now() }
    },
    async createTenantDek(keyId: string): Promise<TenantDek | null> {
      return this.getTenantDek(keyId)
    },
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    registerEntityIds({
      customers: { replay_test_company: companyEntityId },
      customer_accounts: { replay_test_portal_user: portalUserEntityId },
    })

    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'aad_replay_test', POSTGRES_PASSWORD: 'test' })
      .withLabels({ 'open-mercato.test': 'aad-replay-prevention' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()

    orm = await MikroORM.init({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'aad_replay_test',
      user: 'postgres',
      password: 'test',
      entities: [CompanyEntity, PortalUserEntity],
      discovery: { warnWhenNoEntities: false },
    })

    const conn = orm.em.getConnection()
    await conn.execute(`
      create table encryption_maps (
        id uuid primary key,
        entity_id text not null,
        tenant_id uuid,
        organization_id uuid,
        fields_json jsonb not null,
        is_active boolean not null default true,
        deleted_at timestamptz,
        created_at timestamptz not null default now()
      )
    `)
    await conn.execute(`
      create table replay_test_companies (
        id uuid primary key default gen_random_uuid(),
        tenant_id uuid not null,
        organization_id uuid not null,
        display_name text not null,
        description text
      )
    `)
    await conn.execute(`
      create table replay_test_portal_users (
        id uuid primary key default gen_random_uuid(),
        tenant_id uuid not null,
        organization_id uuid not null,
        display_name text not null
      )
    `)
    await conn.execute(
      `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active) values (?, ?, ?, null, ?::jsonb, true)`,
      [randomUUID(), companyEntityId, tenantId, JSON.stringify([{ field: 'display_name' }, { field: 'description' }])],
    )
    await conn.execute(
      `insert into encryption_maps (id, entity_id, tenant_id, organization_id, fields_json, is_active) values (?, ?, ?, null, ?::jsonb, true)`,
      [randomUUID(), portalUserEntityId, tenantId, JSON.stringify([{ field: 'display_name' }])],
    )

    encryptionService = new TenantDataEncryptionService(orm.em as never, { kms, isolatedKeyCache: true })
    registerTenantEncryptionSubscriber(orm.em, encryptionService)
  }, 120_000)

  afterAll(async () => {
    if (originalToggle === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = originalToggle
    await orm?.close(true)
    await postgres?.stop()
  })

  it('prevents a copied v2 ciphertext from being stored or read in cleartext in another org, record, field, or entity', async () => {
    const secretDescription = 'Org A board-only acquisition plan'
    const writeEm = orm!.em.fork()
    const companyA = writeEm.create(CompanyEntity, {
      tenantId,
      organizationId: orgA,
      displayName: 'Org A Holdings',
      description: secretDescription,
    })
    await writeEm.persist(companyA).flush()

    const companyAId = String((companyA as { id: string }).id)
    const [rawRowA] = await orm!.em.getConnection().execute<Array<{ description: string; display_name: string }>>(
      'select description, display_name from replay_test_companies where id = ?',
      [companyAId],
    )
    expect(isEncryptedPayloadShape(rawRowA.description)).toBe(true)
    expect(parseEncryptedPayload(rawRowA.description)?.version).toBe('v2')
    expect(rawRowA.description).not.toContain(secretDescription)

    // Legitimate read of Company A returns plaintext.
    const loadedA = await findOneWithDecryption(
      orm!.em.fork(),
      CompanyEntity,
      { id: companyAId },
      undefined,
      { tenantId, organizationId: orgA, encryptionService },
    ) as { description: string } | null
    expect(loadedA?.description).toBe(secretDescription)

    // 1. Attempting to save the copied ciphertext into an Organization B company via ORM fails closed.
    const attackerEm = orm!.em.fork()
    const attackerCompany = attackerEm.create(CompanyEntity, {
      tenantId,
      organizationId: orgB,
      displayName: 'Org B Shell Co',
      description: rawRowA.description,
    })
    await expect(attackerEm.persist(attackerCompany).flush())
      .rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.WRONG_KEY })

    // 2. Even if copied directly in SQL to another company record (same entity & field, different recordId), read MUST NOT decrypt.
    const directCompanyBId = randomUUID()
    await orm!.em.getConnection().execute(
      'insert into replay_test_companies (id, tenant_id, organization_id, display_name, description) values (?, ?, ?, ?, ?)',
      [directCompanyBId, tenantId, orgB, 'Plain Co B', rawRowA.description],
    )
    const loadedB = await findOneWithDecryption(
      orm!.em.fork(),
      CompanyEntity,
      { id: directCompanyBId },
      undefined,
      { tenantId, organizationId: orgB, encryptionService },
    ) as { description: string } | null
    expect(loadedB?.description).not.toBe(secretDescription)

    // 3. Even if copied directly in SQL to another field (display_name) on the same record, read MUST NOT decrypt.
    await orm!.em.getConnection().execute(
      'update replay_test_companies set display_name = ? where id = ?',
      [rawRowA.description, companyAId],
    )
    const loadedSwappedField = await findOneWithDecryption(
      orm!.em.fork(),
      CompanyEntity,
      { id: companyAId },
      undefined,
      { tenantId, organizationId: orgA, encryptionService },
    ) as { displayName: string; description: string } | null
    expect(loadedSwappedField?.displayName).not.toBe(secretDescription)
    expect(loadedSwappedField?.description).toBe(secretDescription)

    // 4. Even if copied directly in SQL to another entity (portal user display_name), read MUST NOT decrypt.
    const portalUserId = randomUUID()
    await orm!.em.getConnection().execute(
      'insert into replay_test_portal_users (id, tenant_id, organization_id, display_name) values (?, ?, ?, ?)',
      [portalUserId, tenantId, orgB, rawRowA.description],
    )
    const loadedPortalUser = await findOneWithDecryption(
      orm!.em.fork(),
      PortalUserEntity,
      { id: portalUserId },
      undefined,
      { tenantId, organizationId: orgB, encryptionService },
    ) as { displayName: string } | null
    expect(loadedPortalUser?.displayName).not.toBe(secretDescription)
  }, 60_000)

  it('preserves reading legacy v1 ciphertexts, blocks v1 replay on ORM create/update, and upgrades to v2 on update', async () => {
    const legacySecret = 'Legacy v1 record secret'
    const legacyV1 = encryptWithAesGcm(legacySecret, tenantKey).raw
    const legacyId = randomUUID()

    await orm!.em.getConnection().execute(
      'insert into replay_test_companies (id, tenant_id, organization_id, display_name, description) values (?, ?, ?, ?, ?)',
      [legacyId, tenantId, orgA, 'Legacy Co', legacyV1],
    )

    // Backward compatibility: legacy v1 row still decrypts cleanly.
    const readEm = orm!.em.fork()
    const loaded = await findOneWithDecryption(
      readEm,
      CompanyEntity,
      { id: legacyId },
      undefined,
      { tenantId, organizationId: orgA, encryptionService },
    ) as { id: string; description: string } | null
    expect(loaded?.description).toBe(legacySecret)

    // Replaying the legacy v1 ciphertext into a new record via ORM is blocked.
    const createEm = orm!.em.fork()
    const replayed = createEm.create(CompanyEntity, {
      tenantId,
      organizationId: orgB,
      displayName: 'Replay Attempt',
      description: legacyV1,
    })
    await expect(createEm.persist(replayed).flush())
      .rejects.toMatchObject({ code: TenantDataEncryptionErrorCode.WRONG_KEY })

    // Updating a legitimate record upgrades its stored ciphertext from v1 to AAD-bound v2.
    loaded!.description = 'Upgraded to v2 secret'
    await readEm.flush()
    const [upgradedRow] = await orm!.em.getConnection().execute<Array<{ description: string }>>(
      'select description from replay_test_companies where id = ?',
      [legacyId],
    )
    expect(parseEncryptedPayload(upgradedRow.description)?.version).toBe('v2')

    const reread = await findOneWithDecryption(
      orm!.em.fork(),
      CompanyEntity,
      { id: legacyId },
      undefined,
      { tenantId, organizationId: orgA, encryptionService },
    ) as { description: string } | null
    expect(reread?.description).toBe('Upgraded to v2 secret')
  }, 60_000)
})
