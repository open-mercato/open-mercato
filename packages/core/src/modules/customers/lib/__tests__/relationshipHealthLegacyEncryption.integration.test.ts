import { randomBytes, randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import * as entitiesModule from '@open-mercato/core/modules/entities/data/entities'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { decryptCustomFieldValue, resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import {
  encryptLegacyRelationshipHealth,
  prepareLegacyRelationshipHealthRefresh,
  RELATIONSHIP_HEALTH_LEGACY_BATCH_SIZE,
  RELATIONSHIP_HEALTH_LEGACY_ENTITY_IDS,
} from '../relationshipHealthLegacyEncryption'
import { readLegacyRelationshipHealthValues, replaceLegacyRelationshipHealthValues } from '../relationshipHealthLegacyValues'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const profileEntity = 'customers:customer_company_profile'
const customerEntity = 'customers:customer_entity'
const options = [{ value: 'healthy', label: 'Healthy' }, { value: 'monitor', label: 'Monitor' }]

describeWithPostgres('legacy relationship health encryption against PostgreSQL', () => {
  const previousEnv = {
    enabled: process.env.TENANT_DATA_ENCRYPTION,
    fallback: process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY,
  }
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM

  const seedDefinition = (seed: ReturnType<MikroORM['em']['fork']>, values: Partial<CustomFieldDef>) => seed.create(CustomFieldDef, {
    key: 'relationship_health',
    kind: 'select',
    isActive: true,
    configJson: { options, label: 'Relationship health' },
    createdAt: new Date(),
    ...values,
  } as CustomFieldDef)

  const seedValue = (seed: ReturnType<MikroORM['em']['fork']>, values: Partial<CustomFieldValue>) => seed.create(CustomFieldValue, {
    fieldKey: 'relationship_health',
    recordId: randomUUID(),
    createdAt: new Date(),
    ...values,
  } as CustomFieldValue)

  const storedRows = async (ids: string[]) => new Map(
    (await orm.em.fork().find(CustomFieldValue, { id: { $in: ids } })).map((row) => [row.id, row]),
  )

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = randomBytes(32).toString('base64')
    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'health_test', POSTGRES_USER: 'health_test', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      entities: Object.values(entitiesModule).filter((value) => typeof value === 'function'),
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'health_test',
      user: 'health_test',
      password,
    })
    await orm.schema.refresh()
  }, 120_000)

  afterAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = previousEnv.enabled
    process.env.TENANT_DATA_ENCRYPTION_FALLBACK_KEY = previousEnv.fallback
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it('flips every definition of the tenant, seals only covered values of every storage kind across pages and is idempotent', async () => {
    const tenantId = randomUUID()
    const otherTenantId = randomUUID()
    const coveredOrg = randomUUID()
    const overrideOrg = randomUUID()
    const uncoveredOrg = randomUUID()
    const seed = orm.em.fork()
    const tenantWide = seedDefinition(seed, { tenantId, organizationId: null, entityId: profileEntity })
    const override = seedDefinition(seed, { tenantId, organizationId: overrideOrg, entityId: customerEntity })
    const inactive = seedDefinition(seed, { tenantId, organizationId: uncoveredOrg, entityId: customerEntity, isActive: false })
    const otherTenant = seedDefinition(seed, { tenantId: otherTenantId, organizationId: null, entityId: profileEntity })
    const pageCount = RELATIONSHIP_HEALTH_LEGACY_BATCH_SIZE + 2
    const paged = Array.from({ length: pageCount }, (_, index) => seedValue(seed, {
      tenantId, organizationId: coveredOrg, entityId: profileEntity, valueText: index % 2 ? 'healthy' : 'monitor',
    }))
    const nonText = [
      { row: seedValue(seed, { tenantId, organizationId: coveredOrg, entityId: profileEntity, valueMultiline: 'line one\nline two' }), kind: 'multiline', logical: 'line one\nline two' },
      { row: seedValue(seed, { tenantId, organizationId: coveredOrg, entityId: profileEntity, valueInt: 0 }), kind: 'integer', logical: 0 },
      { row: seedValue(seed, { tenantId, organizationId: coveredOrg, entityId: profileEntity, valueFloat: 2.5 }), kind: 'float', logical: 2.5 },
      { row: seedValue(seed, { tenantId, organizationId: coveredOrg, entityId: profileEntity, valueBool: false }), kind: 'boolean', logical: false },
    ]
    const overridden = seedValue(seed, { tenantId, organizationId: overrideOrg, entityId: customerEntity, valueText: 'monitor' })
    const uncovered = seedValue(seed, { tenantId, organizationId: uncoveredOrg, entityId: customerEntity, valueText: 'healthy' })
    const deleted = seedValue(seed, { tenantId, organizationId: coveredOrg, entityId: profileEntity, valueText: 'healthy', deletedAt: new Date() })
    const foreign = seedValue(seed, { tenantId: otherTenantId, organizationId: coveredOrg, entityId: profileEntity, valueText: 'healthy' })
    await seed.flush()

    const result = await orm.em.fork().transactional((em) => encryptLegacyRelationshipHealth(em, tenantId))

    const read = orm.em.fork()
    const definitions = await read.find(CustomFieldDef, { id: { $in: [tenantWide.id, override.id, inactive.id, otherTenant.id] } })
    const configOf = (id: string) => definitions.find((entry) => entry.id === id)?.configJson
    expect(configOf(tenantWide.id)).toEqual({ options, label: 'Relationship health', encrypted: true })
    expect(configOf(override.id)).toMatchObject({ encrypted: true })
    expect(configOf(inactive.id)).toMatchObject({ encrypted: true })
    expect(configOf(otherTenant.id)).not.toHaveProperty('encrypted')
    expect(result.definitionScopes).toHaveLength(3)

    const allIds = [...paged, ...nonText.map(({ row }) => row), overridden, uncovered, deleted, foreign].map(({ id }) => id)
    const stored = await storedRows(allIds)
    const service = resolveTenantEncryptionService(read)
    for (const row of [...paged, overridden]) {
      const sealed = stored.get(row.id)?.valueText
      expect(isEncryptedPayloadShape(sealed)).toBe(true)
      await expect(decryptCustomFieldValue(sealed, tenantId, service, undefined, { kind: 'select' })).resolves.toBe(row.valueText)
    }
    for (const { row, kind, logical } of nonText) {
      const sealedRow = stored.get(row.id)
      expect(sealedRow).toMatchObject({ valueMultiline: null, valueInt: null, valueFloat: null, valueBool: null })
      expect(isEncryptedPayloadShape(sealedRow?.valueText)).toBe(true)
      await expect(decryptCustomFieldValue(sealedRow?.valueText, tenantId, service, undefined, { kind })).resolves.toEqual(logical)
    }
    expect(stored.get(uncovered.id)?.valueText).toBe('healthy')
    expect(stored.get(deleted.id)?.valueText).toBe('healthy')
    expect(stored.get(foreign.id)?.valueText).toBe('healthy')
    expect(result.records).toEqual([])
    expect(result.reindexScopes).toHaveLength(2)
    expect(result.reindexScopes).toEqual(expect.arrayContaining([
      { entityType: profileEntity, organizationId: coveredOrg },
      { entityType: customerEntity, organizationId: overrideOrg },
    ]))

    const rerun = await orm.em.fork().transactional((em) => encryptLegacyRelationshipHealth(em, tenantId))
    expect(rerun).toEqual({ tenantId, definitionScopes: [], records: [], reindexScopes: [] })
    const afterRerun = await storedRows(allIds)
    expect([...afterRerun].map(([id, row]) => [id, row.valueText])).toEqual([...stored].map(([id, row]) => [id, row.valueText]))
  }, 120_000)

  it('replaces a page in one statement only where every stored column still matches what was read', async () => {
    const tenantId = randomUUID()
    const otherTenantId = randomUUID()
    const seed = orm.em.fork()
    const unchanged = seedValue(seed, { tenantId, organizationId: null, entityId: profileEntity, valueText: 'healthy' })
    const changed = seedValue(seed, { tenantId, organizationId: null, entityId: profileEntity, valueInt: 7 })
    const foreign = seedValue(seed, { tenantId: otherTenantId, organizationId: null, entityId: profileEntity, valueText: 'healthy' })
    await seed.flush()
    const page = [
      ...await readLegacyRelationshipHealthValues(orm.em.fork(), { tenantId, entityIds: RELATIONSHIP_HEALTH_LEGACY_ENTITY_IDS, limit: 10 }),
      ...await readLegacyRelationshipHealthValues(orm.em.fork(), { tenantId: otherTenantId, entityIds: RELATIONSHIP_HEALTH_LEGACY_ENTITY_IDS, limit: 10 }),
    ]
    expect(page.map(({ id }) => id).sort()).toEqual([unchanged.id, changed.id, foreign.id].sort())
    await orm.em.fork().nativeUpdate(CustomFieldValue, { id: changed.id }, { valueInt: 8 })

    const replaced = await orm.em.fork().transactional((em) => replaceLegacyRelationshipHealthValues(
      em,
      tenantId,
      page.map((value) => ({ value, sealed: `sealed-${value.id}` })),
    ))

    expect([...replaced]).toEqual([unchanged.id])
    const stored = await storedRows([unchanged.id, changed.id, foreign.id])
    expect(stored.get(unchanged.id)).toMatchObject({ valueText: `sealed-${unchanged.id}`, valueInt: null })
    expect(stored.get(changed.id)).toMatchObject({ valueText: null, valueInt: 8 })
    expect(stored.get(foreign.id)?.valueText).toBe('healthy')
  }, 60_000)

  it('waits for an in-flight definition edit and keeps it alongside the encryption flag', async () => {
    const tenantId = randomUUID()
    const seed = orm.em.fork()
    const definition = seedDefinition(seed, { tenantId, organizationId: null, entityId: profileEntity })
    await seed.flush()
    const addedOption = { value: 'at_risk', label: 'At risk' }

    const editor = orm.em.fork()
    await editor.begin()
    let finished = false
    try {
      const editing = await editor.findOneOrFail(CustomFieldDef, { id: definition.id }, { lockMode: LockMode.PESSIMISTIC_WRITE })
      editing.configJson = { ...(editing.configJson ?? {}), options: [...options, addedOption] }
      await editor.flush()
      const running = orm.em.fork().transactional((em) => encryptLegacyRelationshipHealth(em, tenantId)).then((outcome) => {
        finished = true
        return outcome
      })
      await new Promise((resolve) => setTimeout(resolve, 500))
      expect(finished).toBe(false)
      await editor.commit()
      await expect(running).resolves.toMatchObject({ definitionScopes: [{ organizationId: null, entityId: profileEntity }] })
    } finally {
      if (editor.isInTransaction()) await editor.rollback()
    }

    const [stored] = await orm.em.fork().find(CustomFieldDef, { id: definition.id })
    expect(stored.configJson).toEqual({ options: [...options, addedOption], label: 'Relationship health', encrypted: true })
  }, 60_000)

  it('seals a plaintext value written after the upgrade committed and refreshes both records after commit', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const seed = orm.em.fork()
    seedDefinition(seed, { tenantId, organizationId: null, entityId: profileEntity })
    const committed = seedValue(seed, { tenantId, organizationId, entityId: profileEntity, valueText: 'healthy' })
    await seed.flush()
    const result = await orm.em.fork().transactional((em) => encryptLegacyRelationshipHealth(em, tenantId))
    expect(result.records).toEqual([{ entityType: profileEntity, recordId: committed.recordId, organizationId }])

    const lateSeed = orm.em.fork()
    const straggler = seedValue(lateSeed, { tenantId, organizationId, entityId: profileEntity, valueText: 'monitor' })
    await lateSeed.flush()
    const eventBus = { emitEvent: jest.fn(async () => undefined) }

    await prepareLegacyRelationshipHealthRefresh(result, { eventBus, em: orm.em })()

    const stored = await storedRows([committed.id, straggler.id])
    const service = resolveTenantEncryptionService(orm.em.fork())
    expect(isEncryptedPayloadShape(stored.get(straggler.id)?.valueText)).toBe(true)
    await expect(decryptCustomFieldValue(stored.get(straggler.id)?.valueText, tenantId, service, undefined, { kind: 'select' })).resolves.toBe('monitor')
    expect(eventBus.emitEvent.mock.calls.map(([event, payload]) => [event, (payload as { recordId?: string }).recordId])).toEqual([
      ['query_index.upsert_one', committed.recordId],
      ['query_index.upsert_one', straggler.recordId],
    ])
  }, 60_000)
})
