/** @jest-environment node */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import type { StartedTestContainer } from 'testcontainers'
import { CustomerEntity, CustomerPersonProfile } from '@open-mercato/core/modules/customers/data/entities'
import { CustomFieldDef, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { createDerivedKeyKmsService } from '@open-mercato/shared/lib/encryption/kms'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { SortDir, type QueryOptions } from '@open-mercato/shared/lib/query/types'
import { EntityIndexCoverage, EntityIndexRow } from '../data/entities'
import { HybridQueryEngine } from '../lib/engine'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip
const CUSTOMER_ENTITY = 'customers:customer_entity'
const PERSON_PROFILE = 'customers:customer_person_profile'

describeWithPostgres('encrypted HybridQueryEngine candidates on PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: Awaited<ReturnType<typeof MikroORM.init>>

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_DB: 'sort_test', POSTGRES_USER: 'sort_test', POSTGRES_PASSWORD: 'sort_test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()
    orm = await MikroORM.init({
      entities: [CustomerEntity, CustomerPersonProfile, CustomFieldDef, EncryptionMap, EntityIndexCoverage, EntityIndexRow],
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'sort_test',
      user: 'sort_test',
      password: 'sort_test',
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  test('preserves scoped pages with and without a joined custom-field predicate', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      TENANT_DATA_ENCRYPTION: 'true',
      OM_ENCRYPTED_SORT_MAX_ROWS: '',
    })
    try {
      const em = orm.em.fork()
      const tenantId = randomUUID()
      const organizationId = randomUUID()
      const otherTenantId = randomUUID()
      const otherOrganizationId = randomUUID()
      const kms = createDerivedKeyKmsService('encrypted-sort-fixture')
      const dek = (await kms.getTenantDek(tenantId))!
      const otherDek = (await kms.getTenantDek(otherTenantId))!
      em.create(EncryptionMap, {
        entityId: CUSTOMER_ENTITY, tenantId, organizationId,
        fieldsJson: [{ field: 'primaryEmail' }],
      })
      em.create(CustomFieldDef, {
        entityId: PERSON_PROFILE, key: 'team', kind: 'text', tenantId, organizationId,
        isActive: true,
      })
      const seed = (
        name: string,
        email: string | null,
        team: string | null,
        scope = { tenantId, organizationId },
      ) => {
        const { key } = scope.tenantId === tenantId ? dek : otherDek
        const entity = em.create(CustomerEntity, {
          ...scope,
          id: randomUUID(),
          kind: 'person',
          displayName: name,
          primaryEmail: email === null ? null : encryptWithAesGcm(email, key).value,
        })
        em.create(EntityIndexRow, { ...scope, entityType: CUSTOMER_ENTITY, entityId: entity.id, doc: {} })
        if (team !== null) {
          const profile = em.create(CustomerPersonProfile, { ...scope, id: randomUUID(), entity })
          em.create(EntityIndexRow, { ...scope, entityType: PERSON_PROFILE, entityId: profile.id, doc: { 'cf:team': team } })
        }
        return entity.id
      }
      const first = seed('First', 'alpha@example.test', 'red')
      const tied = seed('Tied', 'alpha@example.test', 'blue')
      const last = seed('Last', 'beta@example.test', 'red')
      const missing = seed('Missing profile', null, null)
      seed('Other organization', 'a@example.test', 'red', { tenantId, organizationId: otherOrganizationId })
      seed('Other tenant', 'a@example.test', 'red', { tenantId: otherTenantId, organizationId })
      await em.flush()

      const fallback = { query: jest.fn(async () => {
        throw new Error('[internal] The encrypted candidate fixture must use HybridQueryEngine')
      }) }
      const encryption = new TenantDataEncryptionService(em, { kms })
      const engine = new HybridQueryEngine(em, fallback as unknown as BasicQueryEngine, undefined, undefined, () => encryption)
      const opts: QueryOptions = {
        tenantId,
        organizationIds: [organizationId],
        fields: ['id', 'primary_email', 'cf:team'],
        skipAutoReindex: true,
        customFieldSources: [{
          entityId: PERSON_PROFILE,
          table: 'customer_people',
          alias: 'person_profile',
          join: { fromField: 'id', toField: 'entity_id' },
        }],
      }
      const query = (dir: SortDir, page: number, filters?: QueryOptions['filters']) => engine.query<{
        id: string; primary_email: string | null; cf_team?: string
      }>(CUSTOMER_ENTITY, {
        ...opts, filters, sort: [{ field: 'primary_email', dir }], page: { page, pageSize: 2 },
      })
      const tiedIds = [first, tied].sort(new Intl.Collator(undefined, { sensitivity: 'base', numeric: true }).compare)
      const firstPage = await query(SortDir.Asc, 1)
      expect(firstPage.total).toBe(4)
      expect(firstPage.items.map(({ id }) => id)).toEqual(tiedIds)
      expect(firstPage.items.map(({ primary_email: email }) => email)).toEqual(['alpha@example.test', 'alpha@example.test'])
      expect((await query(SortDir.Asc, 2)).items.map(({ id }) => id)).toEqual([last, missing])
      expect((await query(SortDir.Desc, 1)).items.map(({ id }) => id)).toEqual([missing, last])
      expect((await query(SortDir.Desc, 2)).items.map(({ id }) => id)).toEqual(tiedIds)

      const filtered = await query(SortDir.Asc, 1, { 'cf:team': { $eq: 'red' } })
      expect(filtered.total).toBe(2)
      expect(filtered.items.map(({ id, cf_team: team }) => [id, team])).toEqual([[first, 'red'], [last, 'red']])
      expect(fallback.query).toHaveBeenCalledTimes(0)
    } finally {
      env.restore()
    }
  })
})
