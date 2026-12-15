import { randomUUID } from 'node:crypto'
import { MigrationRunner } from '@mikro-orm/migrations'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { decryptWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import * as customers from '../../data/entities'
import { defaultEncryptionMaps } from '../../encryption'
import { backfillCompanyIdentifiers } from '../../lib/backfillCompanyIdentifiers'
import { hashCompanyIdentifier } from '../../lib/companyIdentifierLookup'
import { Migration20261215121827_customers } from '../Migration20261215121827_customers'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const identifierEntity = 'customers:customer_company_identifier'
const profileEntity = 'customers:customer_company_profile'
type Scope = { tenantId: string; organizationId: string }

describeWithPostgres('company identifier migration and encrypted VAT upgrade', () => {
  let postgres: StartedTestContainer
  let orm: MikroORM
  let encryptionService: TenantDataEncryptionService
  const previousIds = getEntityIds(false)
  const dek = generateDek()

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'identifiers', POSTGRES_USER: 'crm', POSTGRES_PASSWORD: 'crm' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    const connection = {
      host: postgres.getHost(), port: postgres.getMappedPort(5432), dbName: 'identifiers', user: 'crm', password: 'crm',
    }
    const entities = [...Object.values(customers), EncryptionMap]
    const legacy = await MikroORM.init({
      ...connection, entities: entities.filter((entity) => entity !== customers.CustomerCompanyIdentifier),
    })
    try {
      await legacy.schema.create()
    } finally {
      await legacy.close(true)
    }
    orm = await MikroORM.init({ ...connection, entities })
    registerEntityIds({ customers: { customer_company_identifier: identifierEntity, customer_company_profile: profileEntity } })
    encryptionService = new TenantDataEncryptionService(orm.em, {
      defaultEncryptionMaps,
      isolatedKeyCache: true,
      kms: {
        isHealthy: () => true,
        getTenantDek: async (tenantId) => ({ tenantId, key: dek, fetchedAt: Date.now() }),
        createTenantDek: async () => null,
      },
    })
    registerTenantEncryptionSubscriber(orm.em, encryptionService)
  }, 120_000)

  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, TENANT_DATA_ENCRYPTION: 'yes' })
    delete process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY
    delete process.env.TENANT_DATA_ENCRYPTION_KEY
    delete process.env.LOOKUP_HASH_PEPPER
    delete process.env.LOOKUP_HASH_OLD_PEPPER
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  afterAll(async () => {
    registerEntityIds(previousIds)
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  async function migrate(direction: 'up' | 'down') {
    const driver = orm.em.getDriver()
    const runner = new MigrationRunner(driver, { transactional: true }, orm.config)
    await runner.run(new Migration20261215121827_customers(driver, orm.config), direction)
  }

  async function createCompany(scope: Scope, taxId: string | null) {
    const em = orm.em.fork()
    const entity = em.create(customers.CustomerEntity, { ...scope, kind: 'company', displayName: 'Company' })
    em.create(customers.CustomerCompanyProfile, { ...scope, entity, taxId })
    await em.flush()
    return entity.id
  }

  async function backfill(scope: Scope) {
    const container = createContainer().register('tenantEncryptionService', asValue(encryptionService))
    await orm.em.fork().transactional((em) => backfillCompanyIdentifiers({ ...scope, em, container }))
  }

  it.each([
    { encrypted: true, keyed: false },
    { encrypted: true, keyed: true },
    { encrypted: false, keyed: false },
    { encrypted: false, keyed: true },
  ])('preserves VAT spelling and storage policy (encrypted=$encrypted, keyed=$keyed)', async ({ encrypted, keyed }) => {
    process.env.TENANT_DATA_ENCRYPTION = encrypted ? 'yes' : 'no'
    if (keyed) process.env.LOOKUP_HASH_PEPPER = randomUUID()
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const otherOrg = { ...scope, organizationId: randomUUID() }
    const otherTenant = { ...scope, tenantId: randomUUID() }
    const em = orm.em.fork()
    const profileMap = {
      entityId: profileEntity, fieldsJson: [{ field: 'tax_id' }], createdAt: new Date(), updatedAt: new Date(),
    }
    em.create(EncryptionMap, { ...scope, ...profileMap, isActive: encrypted })
    em.create(EncryptionMap, { ...otherOrg, ...profileMap, isActive: false })
    await em.flush()
    const taxId = 'Pl ab-00 89'
    const companyEntityId = await createCompany(scope, taxId)
    await createCompany(scope, null)
    await createCompany(otherOrg, taxId)
    const otherTenantCompanyId = await createCompany(otherTenant, taxId)
    const readMirror = () => em.execute<Array<{ tax_id: string }>>(
      'select tax_id from customer_companies where entity_id = ?', [companyEntityId],
    )
    const mirror = await readMirror()
    const readValue = (stored: string) => encrypted ? decryptWithAesGcm(stored, dek) : stored
    expect(readValue(mirror[0].tax_id)).toBe(taxId)
    await migrate('up')
    const fields = [{ field: 'value' }, { field: 'raw_value' }]
    expect(defaultEncryptionMaps.find((entry) => entry.entityId === identifierEntity)?.fields).toEqual(fields)
    const readMaps = () => em.execute(
      'select organization_id, fields_json from encryption_maps where tenant_id = ? and entity_id = ?',
      [scope.tenantId, identifierEntity],
    )
    const expectedMaps = encrypted ? [{ organization_id: scope.organizationId, fields_json: fields }] : []
    expect(await readMaps()).toEqual(expectedMaps)
    const readStored = () => em.execute<Array<{ id: string; value: string; raw_value: string; value_hash: string | null }>>(
      'select id, value, raw_value, value_hash from customer_company_identifiers where tenant_id = ?', [scope.tenantId],
    )
    expect(await readStored()).toEqual([])
    await backfill(scope)
    const stored = await readStored()
    expect(stored).toHaveLength(1)
    const [identifier] = stored
    expect(readValue(identifier.value)).toBe(taxId)
    expect(readValue(identifier.raw_value)).toBe(taxId)
    expect(identifier.value_hash).toBe(keyed ? hashCompanyIdentifier(taxId, scope.organizationId) : null)
    if (!keyed) process.env.LOOKUP_HASH_PEPPER = randomUUID()
    await backfill(scope)
    const valueHash = hashCompanyIdentifier(taxId, scope.organizationId)
    expect(valueHash).toMatch(/^v2:/)
    expect(await readStored()).toEqual([{ ...identifier, value_hash: valueHash }])
    const rows = await findWithDecryption(orm.em.fork(), customers.CustomerCompanyIdentifier, {
      ...scope, companyEntityId, valueHash,
    }, {}, { ...scope, encryptionService })
    expect(rows).toMatchObject([{
      id: identifier.id, companyEntityId, category: 'tax', type: 'generic_tax', country: null,
      value: taxId, rawValue: taxId, normalizationVersion: 1, isPrimary: true,
      verifiedAt: null, verificationSource: null, updatedAt: expect.any(Date),
    }])
    await migrate('down')
    await migrate('up')
    expect(await readStored()).toEqual([{ ...identifier, value_hash: valueHash }])
    expect(await readMirror()).toEqual(mirror)
    expect(await readMaps()).toEqual(expectedMaps)
    expect(await em.execute(
      'select id from customer_company_identifiers where company_entity_id = ?', [otherTenantCompanyId],
    )).toEqual([])
  })

  it('rolls back earlier batches when a later VAT ID conflicts with an existing primary', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    await migrate('up')
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const em = orm.em.fork()
    const ids = Array.from({ length: 101 }, () => randomUUID()).sort()
    for (const id of ids) {
      const entity = em.create(customers.CustomerEntity, { ...scope, id, kind: 'company', displayName: 'Company' })
      em.create(customers.CustomerCompanyProfile, { ...scope, entity, taxId: 'DE0012' })
    }
    await em.flush()
    const companyEntityId = ids[ids.length - 1]
    const existing = em.create(customers.CustomerCompanyIdentifier, {
      ...scope, companyEntityId, category: 'tax', type: 'eu_vat', country: 'DE',
      value: 'DE0013', rawValue: 'DE 0013', normalizationVersion: 1, isPrimary: true,
    })
    await em.flush()
    await expect(backfill(scope)).rejects.toThrow('conflicts with the VAT ID')
    const rows = await findWithDecryption(orm.em.fork(), customers.CustomerCompanyIdentifier, scope, {}, {
      ...scope, encryptionService,
    })
    expect(rows).toMatchObject([{ id: existing.id, companyEntityId, value: 'DE0013', rawValue: 'DE 0013' }])
  })

  it('constrains active identifiers per company, including legacy rows without a country', async () => {
    process.env.LOOKUP_HASH_PEPPER = randomUUID()
    await migrate('up')
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const companyId = await createCompany(scope, null)
    const branchId = await createCompany(scope, null)
    const em = orm.em.fork()
    const digest = hashCompanyIdentifier('ID1', scope.organizationId)
    const insert = (overrides: Partial<customers.CustomerCompanyIdentifier> = {}) => {
      const row = {
        companyEntityId: companyId, category: 'tax', type: 'generic_tax', country: null,
        isPrimary: false, valueHash: digest, ...overrides,
      }
      return em.execute(
        `insert into customer_company_identifiers (tenant_id, organization_id, company_entity_id,
          category, type, country, value, raw_value, value_hash, normalization_version, is_primary, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, 'ID1', 'ID 1', ?, 1, ?, now(), now())`,
        [scope.tenantId, scope.organizationId, row.companyEntityId, row.category, row.type, row.country, row.valueHash, row.isPrimary],
      )
    }
    await insert({ isPrimary: true })
    await insert({ companyEntityId: branchId, isPrimary: true })
    await expect(insert()).rejects.toMatchObject({ code: '23505', constraint: 'customer_company_identifiers_active_unique' })
    await insert({ country: 'GB' })
    await expect(insert({ country: 'GB' })).rejects.toMatchObject({ code: '23505' })
    await insert({ valueHash: null })
    await insert({ valueHash: null })
    await expect(insert({ valueHash: null, isPrimary: true })).rejects.toMatchObject({
      code: '23505', constraint: 'customer_company_identifiers_primary_unique',
    })
    await expect(insert({ category: 'registration', type: 'gb_crn', country: 'GB', isPrimary: true }))
      .rejects.toMatchObject({ code: '23514' })
    await expect(insert({ type: 'eu_vat' })).rejects.toMatchObject({ code: '23514' })
    await expect(insert({ valueHash: 'unkeyed' })).rejects.toMatchObject({ code: '23514' })
    await expect(insert({ companyEntityId: randomUUID() })).rejects.toMatchObject({ code: '23503' })
    await expect(em.execute('delete from customer_entities where id = ?', [companyId])).rejects.toMatchObject({ code: '23503' })
    await em.execute('update customer_company_identifiers set deleted_at = now() where company_entity_id = ?', [companyId])
    await insert({ isPrimary: true })
  })
})
