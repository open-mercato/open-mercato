import { randomUUID } from 'node:crypto'
import { MigrationRunner } from '@mikro-orm/migrations'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { CommandBus, commandRegistry } from '@open-mercato/shared/lib/commands'
import * as customFields from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { decryptEntityFieldWithAesGcm, generateDek } from '@open-mercato/shared/lib/encryption/aes'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import * as customers from '../../data/entities'
import * as customerCommands from '../../commands/shared'
import '../../commands/companies'
import { restoreCompanyTaxId, writeCompanyTaxId } from '../../commands/companyIdentifierMirror'
import {
  assertIdentifierAvailable,
  identifierSnapshot,
  removeCompanyIdentifiers,
  restoreCompanyIdentifiers,
  stageInitialIdentifiers,
} from '../../commands/companyIdentifierRecords'
import { loadCompanyListBatch, rewriteCompanyRelationshipTypeFilterRules } from '../../lib/companyRelationshipTypes'
import { initialCompanyIdentifiers } from '../../lib/companyIdentifierValues'
import { defaultEncryptionMaps } from '../../encryption'
import { backfillCompanyIdentifierDigests, backfillCompanyIdentifiers } from '../../lib/backfillCompanyIdentifiers'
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
  const system = {
    container: createContainer(), auth: null, organizationScope: null, organizationIds: null,
    selectedOrganizationId: null, systemActor: true,
  }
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

  it('hydrates encrypted VAT and company types independently within the selected scope', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const otherOrg = { ...scope, organizationId: randomUUID() }
    const otherTenant = { ...scope, tenantId: randomUUID() }
    const em = orm.em.fork()
    em.create(EncryptionMap, {
      ...scope, entityId: profileEntity, fieldsJson: [{ field: 'tax_id' }], isActive: true,
      createdAt: new Date(), updatedAt: new Date(),
    })
    await em.flush()
    const previous = getEntityIds(false)
    registerEntityIds({ customers: { ...previous.customers, customer_entity: 'customers:customer_entity' } })
    try {
      const profileId = await createCompany(scope, 'DE009')
      const company = em.create(customers.CustomerEntity, { ...scope, kind: 'company', displayName: 'Types only' })
      em.create(customers.CustomerCompanyRelationshipType, { ...scope, company, relationshipType: 'partner' })
      em.create(customers.CustomerCompanyRelationshipType, { ...otherTenant, company, relationshipType: 'supplier' })
      em.create(customers.CustomerCompanyRelationshipType, {
        ...otherOrg, company: em.getReference(customers.CustomerEntity, profileId), relationshipType: 'reseller',
      })
      em.create(customers.CustomerCompanyProfile, { ...otherOrg, entity: company, taxId: 'DE999' })
      await em.flush()
      const [stored] = await em.execute<Array<{ id: string; tax_id: string }>>(
        'select id, tax_id from customer_companies where entity_id = ?', [profileId],
      )
      expect(decryptEntityFieldWithAesGcm(stored.tax_id, dek, {
        tenantId: scope.tenantId, entityId: profileEntity, field: 'tax_id', recordId: stored.id,
      })).toBe('DE009')
      const deleted = em.create(customers.CustomerEntity, {
        ...scope, kind: 'company', displayName: 'Deleted', deletedAt: new Date(),
      })
      em.create(customers.CustomerCompanyRelationshipType, { ...scope, company: deleted, relationshipType: 'reseller' })
      await em.flush()
      const companyIds = [profileId, company.id, deleted.id]
      for (const organizationIds of [[scope.organizationId], [scope.organizationId, otherOrg.organizationId], null]) {
        const rows = await loadCompanyListBatch(orm.em.fork(), { tenantId: scope.tenantId, organizationIds, companyIds })
        expect(rows).toHaveLength(2)
        const withProfile = rows.find((row) => row.id === profileId)
        const withTypes = rows.find((row) => row.id === company.id)
        expect(withProfile?.profile?.taxId).toBe('DE009')
        expect(withProfile?.relationshipTypes).toEqual([])
        expect(withTypes?.profile).toBeNull()
        expect(withTypes?.relationshipTypes).toEqual(['partner'])
        const filter = await rewriteCompanyRelationshipTypeFilterRules({
          root: {
            id: 'group', type: 'group', combinator: 'and',
            children: [
              { id: 'resellers', type: 'rule', field: 'relationship_type', operator: 'has_any_of', value: ['reseller'] },
              { id: 'untyped', type: 'rule', field: 'relationship_type', operator: 'is_empty', value: null },
            ],
          },
        }, { em, tenantId: scope.tenantId, organizationIds })
        expect(filter.root.children).toMatchObject([
          { field: 'id', operator: 'is_empty', value: null },
          { field: 'id', operator: 'is_none_of', value: [company.id] },
        ])
      }
    } finally {
      registerEntityIds(previous)
    }
  })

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
    const readMirror = () => em.execute<Array<{ id: string; tax_id: string }>>(
      'select id, tax_id from customer_companies where entity_id = ?', [companyEntityId],
    )
    const mirror = await readMirror()
    const readValue = (stored: string, recordId: string, entityId = profileEntity, field = 'tax_id') => encrypted
      ? decryptEntityFieldWithAesGcm(stored, dek, { tenantId: scope.tenantId, entityId, field, recordId })
      : stored
    expect(readValue(mirror[0].tax_id, mirror[0].id)).toBe(taxId)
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
    expect(readValue(identifier.value, identifier.id, identifierEntity, 'value')).toBe(taxId)
    expect(readValue(identifier.raw_value, identifier.id, identifierEntity, 'raw_value')).toBe(taxId)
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

  function companyCreation(scope: Scope) {
    jest.spyOn(customerCommands, 'ensureOrganizationBelongsToTenant').mockResolvedValue()
    jest.spyOn(customFields, 'loadCustomFieldSnapshot').mockResolvedValue({})
    const emitted = jest.fn().mockResolvedValue(undefined)
    const request = orm.em.fork()
    const container = createContainer()
    const engine = new DefaultDataEngine(request, container)
    const audit = jest.fn().mockResolvedValue({ id: randomUUID() })
    container.register({
      em: asValue(request),
      tenantEncryptionService: asValue(encryptionService),
      dataEngine: asValue(engine),
      actionLogService: asValue({ log: audit }),
      eventBus: asValue({ emitEvent: emitted }),
    })
    const ctx = { ...system, container, tenantId: scope.tenantId, selectedOrganizationId: scope.organizationId }
    const input = {
      ...scope, displayName: 'Storage test',
      identifiers: [{ category: 'registration', type: 'de_hrb', country: 'DE', value: 'HRB 407' }],
    }
    const command = commandRegistry.get('customers.companies.create')!
    return { command, input, ctx, audit, emitted, engine }
  }

  it('rolls back both parent rows when PostgreSQL rejects the identifier insert', async () => {
    await migrate('up')
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const { command, input, ctx, audit, emitted, engine } = companyCreation(scope)
    const em = orm.em.fork()
    await em.execute("alter table customer_company_identifiers add constraint reject_identifier_fixture check (type <> 'de_hrb') not valid")
    try {
      await expect(command.execute(input, ctx)).rejects.toThrow('reject_identifier_fixture')
      expect(await em.count(customers.CustomerEntity, scope)).toBe(0)
      expect(await em.count(customers.CustomerCompanyProfile, scope)).toBe(0)
      expect(await em.count(customers.CustomerCompanyIdentifier, scope)).toBe(0)
      await engine.flushOrmEntityChanges()
      expect(audit).not.toHaveBeenCalled()
      expect(emitted).not.toHaveBeenCalled()
    } finally {
      await em.execute('alter table customer_company_identifiers drop constraint reject_identifier_fixture')
    }
  })

  it.each([
    { outcome: 'commit', managed: false }, { outcome: 'rollback', managed: false },
    { outcome: 'commit', managed: true }, { outcome: 'rollback', managed: true },
  ] as const)('publishes effects only after outer transaction $outcome (managed=$managed)', async ({ outcome, managed }) => {
    await migrate('up')
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const { command, input, ctx, audit, emitted, engine } = companyCreation(scope)
    const em = orm.em.fork()
    const write = async () => {
      const transactionLifetime = managed ? getTransactionLifetime(em)! : undefined
      await new CommandBus().execute(command.id, {
        input, ctx: { ...ctx, transactionalEm: em, transactionLifetime },
      })
      expect(await em.count(customers.CustomerCompanyIdentifier, scope)).toBe(1)
      expect(audit.mock.calls[0][1]).toBe(em)
      expect(emitted).not.toHaveBeenCalled()
    }
    if (managed) {
      const run = withAtomicFlush(em, [write, () => {
        if (outcome === 'rollback') throw new Error('[internal] Test rollback')
      }], { transaction: true })
      if (outcome === 'rollback') await expect(run).rejects.toThrow('[internal] Test rollback')
      else await run
    } else {
      await em.begin()
      try {
        await write()
        await em[outcome]()
      } finally {
        if (em.isInTransaction()) await em.rollback()
      }
    }
    const reader = orm.em.fork()
    const count = outcome === 'commit' ? 1 : 0
    expect(await reader.count(customers.CustomerEntity, scope)).toBe(count)
    expect(await reader.count(customers.CustomerCompanyProfile, scope)).toBe(count)
    const identifiers = await findWithDecryption(reader, customers.CustomerCompanyIdentifier, scope, {
      fields: ['id', 'companyEntityId'],
    }, scope)
    expect(identifiers).toHaveLength(count)
    expect(emitted.mock.calls.filter(([name]) => name === 'customers.company.created')).toHaveLength(count)
    const events = emitted.mock.calls.filter(([name]) => name.startsWith('customers.company_identifier.'))
    expect(events.map(([name, payload]) => [name, payload])).toEqual(identifiers.map(({ id, companyEntityId }) => [
      'customers.company_identifier.created', { ...scope, id, companyEntityId },
    ]))
    const indexes = emitted.mock.calls.filter(([name, payload]) =>
      (name === 'query_index.upsert_one' || name === 'query_index.delete_one') && payload.entityType === identifierEntity)
    expect(indexes.map(([name, payload]) => [name, payload])).toEqual(identifiers.map(({ id }) => [
      'query_index.upsert_one', { ...scope, entityType: identifierEntity, recordId: id, crudAction: 'created', coverageBaseDelta: 1 },
    ]))
    expect(emitted.mock.calls.length > 0).toBe(outcome === 'commit')
    const delivered = emitted.mock.calls.length
    await engine.flushOrmEntityChanges()
    expect(emitted).toHaveBeenCalledTimes(delivered)
  })

  it('updates and removes the identifier index once per committed VAT change', async () => {
    await migrate('up')
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const { command, input, ctx, emitted } = companyCreation(scope)
    const bus = new CommandBus()
    await bus.execute(command.id, { input: { ...input, identifiers: [], taxId: 'DE 004' }, ctx })
    const row = await findOneWithDecryption(orm.em.fork(), customers.CustomerCompanyIdentifier, scope,
      { fields: ['id', 'companyEntityId'] }, scope)
    expect(row).toBeDefined()
    const { id, companyEntityId } = row!
    emitted.mockClear()
    const update = commandRegistry.get('customers.companies.update')!
    for (const taxId of ['DE 005', 'DE 005', null]) {
      await bus.execute(update.id, { input: { id: companyEntityId, taxId }, ctx })
    }
    const events = emitted.mock.calls.filter(([name]) => name.startsWith('customers.company_identifier.'))
    expect(events.map(([name, payload]) => [name, payload])).toEqual([
      ['customers.company_identifier.updated', { ...scope, id, companyEntityId }],
      ['customers.company_identifier.deleted', { ...scope, id, companyEntityId }],
    ])
    const indexes = emitted.mock.calls.filter(([name, payload]) =>
      (name === 'query_index.upsert_one' || name === 'query_index.delete_one') && payload.entityType === identifierEntity)
    expect(indexes.map(([name, payload]) => [name, payload])).toEqual([
      ['query_index.upsert_one', { ...scope, entityType: identifierEntity, recordId: id, crudAction: 'updated' }],
      ['query_index.delete_one', { ...scope, entityType: identifierEntity, recordId: id, crudAction: 'deleted', coverageBaseDelta: -1 }],
    ])
  })

  it.each([false, true])('preserves verified and deleted rows across VAT writes and replay (keyed=%s)', async (keyed) => {
    if (keyed) process.env.LOOKUP_HASH_PEPPER = randomUUID()
    const translate = (key: string) => key
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const setup = orm.em.fork()
    setup.create(EncryptionMap, {
      ...scope, isActive: true, entityId: profileEntity, fieldsJson: [{ field: 'tax_id' }],
      createdAt: new Date(), updatedAt: new Date(),
    })
    await setup.flush()
    await migrate('up')
    const companyEntityId = await createCompany(scope, 'DE009')
    const owner = { ...scope, companyEntityId }
    await orm.em.fork().transactional(async (em) => {
      const current = await findOneWithDecryption(em, customers.CustomerCompanyProfile, {
        ...scope, entity: companyEntityId,
      }, undefined, scope)
      if (!current) throw new Error('[internal] Missing company profile')
      expect(await writeCompanyTaxId(em, owner, current, 'DE009', translate, system)).toBeNull()
      expect(await em.count(customers.CustomerCompanyIdentifier, owner)).toBe(0)
    })
    const values = initialCompanyIdentifiers(null, [
      { category: 'tax', type: 'eu_vat', country: 'DE', value: 'de 00-9' },
      { category: 'registration', type: 'de_hrb', country: 'DE', value: 'HRB 143' },
    ], scope.organizationId, translate)
    const verifiedAt = new Date('2026-10-24T11:00:00Z')
    const created = await orm.em.fork().transactional(async (em) => {
      const [primary, registration] = stageInitialIdentifiers(em, owner, values)
      primary.verifiedAt = verifiedAt
      primary.verificationSource = 'fixture'
      registration.deletedAt = new Date()
      await em.flush()
      return [primary, registration].map(identifierSnapshot)
    })
    const profile = async (em: typeof setup) => {
      const current = await findOneWithDecryption(em, customers.CustomerCompanyProfile, {
        ...scope, entity: companyEntityId,
      }, undefined, scope)
      if (!current) throw new Error('[internal] Missing company profile')
      return current
    }
    const read = async () => (await findWithDecryption(orm.em.fork(), customers.CustomerCompanyIdentifier,
      owner, { orderBy: { category: 'desc' } }, scope)).map(identifierSnapshot)
    await expect(orm.em.fork().transactional(async (em) =>
      writeCompanyTaxId(em, owner, await profile(em), 'DE009', translate, system))).resolves.toBeNull()
    await expect(read()).resolves.toEqual(created)
    await expect(orm.em.fork().transactional((em) =>
      assertIdentifierAvailable(em, owner, values[0], translate))).rejects.toMatchObject({ status: 409 })
    await expect(orm.em.fork().transactional((em) =>
      restoreCompanyIdentifiers(em, owner, [], null, translate))).rejects.toMatchObject({ status: 409 })
    const change = await orm.em.fork().transactional(async (em) =>
      writeCompanyTaxId(em, owner, await profile(em), 'AB 07', translate, system))
    expect(change).toMatchObject({
      before: created[0],
      after: { id: created[0].id, value: 'AB 07', type: 'generic_tax', country: null, verifiedAt: null, verificationSource: null },
    })
    await expect(orm.em.fork().transactional((em) =>
      removeCompanyIdentifiers(em, owner, translate, created))).rejects.toMatchObject({ status: 409 })
    const logged = JSON.parse(JSON.stringify(change))
    await orm.em.fork().transactional(async (em) => restoreCompanyTaxId(em, owner, await profile(em), 'DE009', logged, translate, system))
    expect((await profile(orm.em.fork())).taxId).toBe('DE009')
    const restored = await read()
    expect(restored).toEqual([{ ...created[0], updatedAt: expect.any(Date) }, created[1]])
    await expect(orm.em.fork().transactional(async (em) =>
      restoreCompanyTaxId(em, owner, await profile(em), 'DE009', logged, translate, system))).rejects.toMatchObject({ status: 409 })
    const snapshots = await orm.em.fork().transactional((em) => removeCompanyIdentifiers(em, owner, translate, restored))
    expect(await read()).toEqual([])
    await orm.em.fork().transactional((em) =>
      restoreCompanyIdentifiers(em, owner, JSON.parse(JSON.stringify(snapshots)), 'DE009', translate))
    expect(await read()).toEqual(restored)
    const persisted = await setup.execute<Array<{ id: string; value: string; value_hash: string | null }>>(
      'select id, value, value_hash from customer_company_identifiers where company_entity_id = ? and is_primary', [companyEntityId],
    )
    expect(decryptEntityFieldWithAesGcm(persisted[0].value, dek, {
      tenantId: scope.tenantId, entityId: identifierEntity, field: 'value', recordId: persisted[0].id,
    })).toBe('DE009')
    expect(persisted[0].value_hash).toBe(keyed ? hashCompanyIdentifier('DE009', scope.organizationId) : null)
    await orm.em.fork().transactional(async (em) => writeCompanyTaxId(em, owner, await profile(em), null, translate, system))
    expect((await read()).every((row) => row.deletedAt)).toBe(true)
    expect((await profile(orm.em.fork())).taxId).toBeNull()
  })

  it('rotates a scoped digest without rewriting ciphertext or invalidating the edit version', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    const setup = orm.em.fork()
    setup.create(EncryptionMap, {
      ...scope, isActive: true, entityId: profileEntity, fieldsJson: [{ field: 'tax_id' }],
      createdAt: new Date(), updatedAt: new Date(),
    })
    await setup.flush()
    await migrate('up')
    const previousKey = randomUUID()
    process.env.LOOKUP_HASH_PEPPER = previousKey
    const companyEntityId = await createCompany(scope, 'PL 001')
    const cliScope = { tenantId: scope.tenantId.toUpperCase(), organizationId: scope.organizationId.toUpperCase() }
    await backfill(cliScope)
    type Stored = { id: string; updated_at: Date; raw_value: string; value: string; value_hash: string }
    const stored = async () => (await setup.execute<Stored[]>(
      'select id, updated_at, raw_value, value, value_hash from customer_company_identifiers where company_entity_id = ?',
      [companyEntityId],
    ))[0]
    const before = await stored()
    expect(before.value_hash).toBe(hashCompanyIdentifier('PL 001', scope.organizationId))
    expect(decryptEntityFieldWithAesGcm(before.raw_value, dek, {
      tenantId: scope.tenantId, entityId: identifierEntity, field: 'raw_value', recordId: before.id,
    })).toBe('PL 001')
    process.env.LOOKUP_HASH_OLD_PEPPER = previousKey
    process.env.LOOKUP_HASH_PEPPER = randomUUID()
    const container = createContainer().register('tenantEncryptionService', asValue(encryptionService))
    const rotate = (apply: boolean) => orm.em.fork().transactional((em) =>
      backfillCompanyIdentifierDigests({ ...cliScope, em, container }, { apply }))
    expect(await rotate(false)).toEqual({ scanned: 1, changed: 1 })
    expect(await stored()).toEqual(before)
    expect(await rotate(true)).toEqual({ scanned: 1, changed: 1 })
    const valueHash = hashCompanyIdentifier('PL 001', scope.organizationId)
    expect(valueHash).not.toBe(before.value_hash)
    expect(await stored()).toEqual({ ...before, value_hash: valueHash })
    delete process.env.LOOKUP_HASH_OLD_PEPPER
    expect(await rotate(true)).toEqual({ scanned: 1, changed: 0 })
  })

  it('advances company and child versions even when the last write is ahead of the clock', async () => {
    const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
    await migrate('up')
    const companyEntityId = await createCompany(scope, 'AB 004')
    await backfill(scope)
    const previous = new Date(Date.now() + 60_000)
    const setup = orm.em.fork()
    await setup.nativeUpdate(customers.CustomerEntity, { ...scope, id: companyEntityId }, { updatedAt: previous })
    await setup.nativeUpdate(customers.CustomerCompanyIdentifier, { ...scope, companyEntityId }, { updatedAt: previous })
    const em = orm.em.fork()
    const company = await findOneWithDecryption(em, customers.CustomerEntity, { ...scope, id: companyEntityId }, {}, scope)
    const identifier = await findOneWithDecryption(em, customers.CustomerCompanyIdentifier, { ...scope, companyEntityId }, {}, scope)
    if (!company || !identifier) throw new Error('[internal] Missing company or identifier')
    expect(company.updatedAt).toEqual(previous)
    expect(identifier.updatedAt).toEqual(previous)
    company.displayName = 'Edited'
    identifier.rawValue = 'AB 004 '
    await em.flush()
    expect(company.updatedAt.getTime()).toBe(previous.getTime() + 1)
    expect(identifier.updatedAt.getTime()).toBe(previous.getTime() + 1)
    const reloaded = await findOneWithDecryption(orm.em.fork(), customers.CustomerCompanyIdentifier, { ...scope, companyEntityId }, {}, scope)
    expect(reloaded?.updatedAt).toEqual(identifier.updatedAt)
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
