/** @jest-environment node */
/**
 * Real-Postgres parity suite for PR #11912 / #11916:
 * Verifies GET /api/auth/users with compact_v2 search_tokens and
 * OM_SEARCH_MAX_CROSS_TENANT_SCOPES=2 across 4 tenants (matches beyond page 1)
 * plus a null-tenant user:
 * - Complete total count across all keyset pages + null-tenant arm
 * - Deterministic, stable pagination across page=1..3 (pageSize=2) with no duplicates or gaps
 * - Authorized organization filtering pushed into search_tokens lookups
 * - Non-superadmin tenant isolation
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { Pool } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { createKmsService, resetKmsServiceForTests } from '@open-mercato/shared/lib/encryption/kms'
import { registerTenantEncryptionSubscriber } from '@open-mercato/shared/lib/encryption/subscriber'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { ensureSearchTokenEntityTypeId, ensureSearchTokenFieldIds } from '@open-mercato/shared/lib/search/dictionary'
import { invalidateAllSearchTokenSchemaCaches } from '@open-mercato/shared/lib/search/storageMode'
import { clearSearchTokenKeyCache, hashSearchToken, resolveSearchTokenWriteKeySet } from '@open-mercato/shared/lib/search/tokenKey'
import { tokenizeIndexField } from '@open-mercato/shared/lib/search/tokenize'
import { Role, RoleAcl, User, UserAcl, UserRole } from '@open-mercato/core/modules/auth/data/entities'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { defaultEncryptionMaps } from '../../encryption'

type RequestContainer = { resolve: (name: string) => unknown }

let currentAuth: AuthContext | null = null
let currentContainerFactory: (() => RequestContainer) | null = null

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => currentAuth),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => {
    if (!currentContainerFactory) {
      throw new Error('[internal] test request container not initialized')
    }
    return currentContainerFactory()
  }),
}))

const { GET } = require('@open-mercato/core/modules/auth/api/users/route') as {
  GET: (req: Request) => Promise<Response>
}

const PG_URL = process.env.OM_SEARCH_TOKENS_PG_URL ?? process.env.OM_QUERY_INDEX_PG_URL
const describeWithPostgres = PG_URL || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

describeWithPostgres('GET /api/auth/users cross-tenant compact_v2 keyset search against PostgreSQL', () => {
  const originalEnv = { ...process.env }
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM
  let schemaName: string | undefined

  const TENANT_1 = '00000000-0000-4000-8000-000000000101'
  const TENANT_2 = '00000000-0000-4000-8000-000000000102'
  const TENANT_3 = '00000000-0000-4000-8000-000000000103'
  const TENANT_4 = '00000000-0000-4000-8000-000000000104'

  const ORG_1 = '00000000-0000-4000-8000-000000000201'
  const ORG_2 = '00000000-0000-4000-8000-000000000202'
  const ORG_3 = '00000000-0000-4000-8000-000000000203'
  const ORG_4 = '00000000-0000-4000-8000-000000000204'

  // Deterministic UUIDs spanning ascending order across tenants + null tenant
  const USER_T1_ID = '00000000-0000-4000-8000-000000001001'
  const USER_T2_ID = '00000000-0000-4000-8000-000000001002'
  const USER_T3_ID = '00000000-0000-4000-8000-000000001003'
  const USER_T4_ID = '00000000-0000-4000-8000-000000001004'
  const USER_NULL_ID = '00000000-0000-4000-8000-000000001005'
  const USER_NONMATCH_ID = '00000000-0000-4000-8000-000000001099'
  const SUPERADMIN_ACTOR_ID = '00000000-0000-4000-8000-000000009001'
  const TENANT2_ADMIN_ACTOR_ID = '00000000-0000-4000-8000-000000009002'

  const ALL_MATCHING_IDS = [USER_T1_ID, USER_T2_ID, USER_T3_ID, USER_T4_ID, USER_NULL_ID]

  function makeRequest(path: string, headers?: HeadersInit) {
    return new Request(`http://localhost${path}`, { method: 'GET', headers })
  }

  beforeAll(async () => {
    process.env.OM_SEARCH_MAX_CROSS_TENANT_SCOPES = '2'
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_KEY = 'users-cross-tenant-pg-test-secret'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff'
    resetKmsServiceForTests()
    TenantDataEncryptionService.resetProcessKeyCachesForTests()
    clearSearchTokenKeyCache()
    invalidateAllSearchTokenSchemaCaches()
    registerEntityIds({ auth: { user: 'auth:user' } } as never)

    const entities = [
      User,
      Role,
      UserRole,
      UserAcl,
      RoleAcl,
      Tenant,
      Organization,
      CustomFieldDef,
      CustomFieldValue,
      EncryptionMap,
    ]

    if (PG_URL) {
      schemaName = `users_xtenant_${randomUUID().replaceAll('-', '')}`
      const admin = new Pool({ connectionString: PG_URL })
      await admin.query(`create schema "${schemaName}"`)
      await admin.end()
      orm = await MikroORM.init({
        entities,
        clientUrl: PG_URL,
        schema: schemaName,
        driverOptions: {
          options: `-c search_path=${schemaName}`,
        },
      })
    } else {
      const { GenericContainer, Wait } = await import('testcontainers')
      postgres = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_DB: 'users_cross_tenant_test',
          POSTGRES_USER: 'users_cross_tenant_test',
          POSTGRES_PASSWORD: 'users_cross_tenant_test',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()
      orm = await MikroORM.init({
        entities,
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        dbName: 'users_cross_tenant_test',
        user: 'users_cross_tenant_test',
        password: 'users_cross_tenant_test',
      })
    }

    await orm.schema.create()

    const kms = createKmsService()
    const rootEncryption = new TenantDataEncryptionService(orm.em, { kms })
    registerTenantEncryptionSubscriber(orm.em, rootEncryption)

    // Create compact_v2 search_tokens tables and indexes in the isolated test schema
    const db = orm.em.getKysely<any>()
    await sql`
      create table search_token_entity_types (
        id smallint generated by default as identity primary key,
        name text not null unique,
        created_at timestamptz(6) not null default now()
      )
    `.execute(db)
    await sql`
      create table search_token_fields (
        id integer generated by default as identity primary key,
        name text not null unique,
        created_at timestamptz(6) not null default now()
      )
    `.execute(db)
    await sql`
      create table search_tokens (
        token_hash bigint not null,
        created_at timestamptz(6) not null default now(),
        tenant_id uuid,
        organization_id uuid,
        entity_id uuid not null,
        field integer not null,
        entity_type smallint not null,
        key_version smallint not null default 0
      )
    `.execute(db)
    await sql`
      create index search_tokens_covering_lookup_idx
        on search_tokens (tenant_id, token_hash, entity_type, field, organization_id)
        include (entity_id)
    `.execute(db)
    await sql`
      create index search_tokens_presence_idx
        on search_tokens (entity_type, tenant_id, organization_id)
    `.execute(db)

    // Seed 4 tenants, 4 organizations, and encryption maps
    const seedEm = orm.em.fork()
    const userEncryptionMap = defaultEncryptionMaps.find((entry) => entry.entityId === 'auth:user')
    const tenantSpecs = [
      { id: TENANT_1, name: 'Tenant One', orgId: ORG_1, orgName: 'Org One' },
      { id: TENANT_2, name: 'Tenant Two', orgId: ORG_2, orgName: 'Org Two' },
      { id: TENANT_3, name: 'Tenant Three', orgId: ORG_3, orgName: 'Org Three' },
      { id: TENANT_4, name: 'Tenant Four', orgId: ORG_4, orgName: 'Org Four' },
    ]
    for (const spec of tenantSpecs) {
      const tenant = seedEm.create(Tenant, { id: spec.id, name: spec.name, isActive: true }, { partial: true })
      seedEm.create(Organization, { id: spec.orgId, tenant, name: spec.orgName, isActive: true }, { partial: true })
      seedEm.create(
        EncryptionMap,
        {
          tenantId: spec.id,
          organizationId: null,
          entityId: 'auth:user',
          fieldsJson: userEncryptionMap?.fields ?? [],
          isActive: true,
        },
        { partial: true },
      )
    }
    await seedEm.flush()

    // Seed 4 tenant-scoped matching users + 1 null-tenant matching user + 1 non-matching user
    const userSpecs = [
      { id: USER_T1_ID, email: 'pagedmatch.one@t1.example', name: 'PagedMatch One', tenantId: TENANT_1, organizationId: ORG_1 },
      { id: USER_T2_ID, email: 'pagedmatch.two@t2.example', name: 'PagedMatch Two', tenantId: TENANT_2, organizationId: ORG_2 },
      { id: USER_T3_ID, email: 'pagedmatch.three@t3.example', name: 'PagedMatch Three', tenantId: TENANT_3, organizationId: ORG_3 },
      { id: USER_T4_ID, email: 'pagedmatch.four@t4.example', name: 'PagedMatch Four', tenantId: TENANT_4, organizationId: ORG_4 },
      { id: USER_NULL_ID, email: 'pagedmatch.global@global.example', name: 'PagedMatch Global', tenantId: null, organizationId: null },
      { id: USER_NONMATCH_ID, email: 'unrelated.person@t4.example', name: 'Unrelated Person', tenantId: TENANT_4, organizationId: ORG_4 },
    ]

    for (const spec of userSpecs) {
      seedEm.create(
        User,
        {
          id: spec.id,
          email: spec.email,
          name: spec.name,
          tenantId: spec.tenantId,
          organizationId: spec.organizationId,
          isConfirmed: true,
        },
        { partial: true },
      )
    }
    await seedEm.flush()

    // Seed compact_v2 search_tokens for every seeded user's email & name
    const searchConfig = resolveSearchConfig()
    const userTypeId = await ensureSearchTokenEntityTypeId(db, 'auth:user')
    const fieldIds = await ensureSearchTokenFieldIds(db, ['email', 'name'])

    for (const spec of userSpecs) {
      const writeKeySet = await resolveSearchTokenWriteKeySet({ tenantId: spec.tenantId }, { kmsService: kms })
      const entries: Array<{ field: 'email' | 'name'; value: string }> = [
        { field: 'email', value: spec.email },
        { field: 'name', value: spec.name },
      ]
      const rows = entries.flatMap(({ field, value }) => {
        const { tokens } = tokenizeIndexField(value, searchConfig, { enablePartials: true })
        const fieldId = fieldIds.get(field)!
        return tokens.map((tok) => {
          const { hash, keyVersion } = hashSearchToken(tok, writeKeySet.encrypted)
          return {
            token_hash: hash,
            tenant_id: spec.tenantId,
            organization_id: spec.organizationId,
            entity_id: spec.id,
            entity_type: userTypeId,
            field: fieldId,
            key_version: keyVersion,
          }
        })
      })
      if (rows.length) {
        await db.insertInto('search_tokens').values(rows).execute()
      }
    }

    currentContainerFactory = () => {
      const em = orm.em.fork()
      const encryptionService = new TenantDataEncryptionService(em, { kms })
      return {
        resolve: (name: string) => {
          switch (name) {
            case 'em':
              return em
            case 'tenantEncryptionService':
              return encryptionService
            case 'kmsService':
              return kms
            case 'rbacService':
              return {
                loadAcl: async (userId: string) => ({
                  isSuperAdmin: userId === SUPERADMIN_ACTOR_ID,
                  features: ['auth.users.list'],
                  organizations: null,
                }),
              }
            default:
              return undefined
          }
        },
      }
    }
  }, 120_000)

  afterAll(async () => {
    currentAuth = null
    currentContainerFactory = null
    try {
      if (orm) {
        if (schemaName && PG_URL) {
          await orm.close(true)
          const admin = new Pool({ connectionString: PG_URL })
          await admin.query(`drop schema if exists "${schemaName}" cascade`)
          await admin.end()
        } else {
          await orm.close(true)
        }
      }
    } finally {
      await postgres?.stop()
      process.env = { ...originalEnv }
      resetKmsServiceForTests()
      TenantDataEncryptionService.resetProcessKeyCachesForTests()
      clearSearchTokenKeyCache()
      invalidateAllSearchTokenSchemaCaches()
    }
  })

  it('returns complete count and stable deterministic pagination across page=1..3 (pageSize=2) with OM_SEARCH_MAX_CROSS_TENANT_SCOPES=2', async () => {
    currentAuth = {
      sub: SUPERADMIN_ACTOR_ID,
      tenantId: null,
      orgId: null,
      isSuperAdmin: true,
      roles: ['superadmin'],
    }

    const runPaginatedSweep = async () => {
      const page1Res = await GET(makeRequest('/api/auth/users?search=pagedmatch&page=1&pageSize=2'))
      const page2Res = await GET(makeRequest('/api/auth/users?search=pagedmatch&page=2&pageSize=2'))
      const page3Res = await GET(makeRequest('/api/auth/users?search=pagedmatch&page=3&pageSize=2'))

      expect(page1Res.status).toBe(200)
      expect(page2Res.status).toBe(200)
      expect(page3Res.status).toBe(200)

      const page1 = await page1Res.json()
      const page2 = await page2Res.json()
      const page3 = await page3Res.json()

      expect(page1.total).toBe(5)
      expect(page1.totalPages).toBe(3)
      expect(page2.total).toBe(5)
      expect(page2.totalPages).toBe(3)
      expect(page3.total).toBe(5)
      expect(page3.totalPages).toBe(3)

      expect(page1.items).toHaveLength(2)
      expect(page2.items).toHaveLength(2)
      expect(page3.items).toHaveLength(1)

      const collected = [...page1.items, ...page2.items, ...page3.items]
      return {
        ids: collected.map((item: { id: string }) => item.id),
        emails: collected.map((item: { email: string }) => item.email),
      }
    }

    const firstSweep = await runPaginatedSweep()
    const secondSweep = await runPaginatedSweep()

    // Confirm tenant-scoped user email is stored encrypted in Postgres (search went through compact_v2 tokens)
    const [storedT4] = await orm.em.getConnection().execute('select email from users where id = ?', [USER_T4_ID])
    expect(storedT4.email).not.toBe('pagedmatch.four@t4.example')

    // Exact complete set (4 tenants including page-2 tenants T3/T4 + null-tenant user) in deterministic ASC order
    expect(firstSweep.ids).toEqual(ALL_MATCHING_IDS)
    expect(new Set(firstSweep.ids).size).toBe(5)
    expect(firstSweep.ids).toEqual(secondSweep.ids)
    expect(firstSweep.emails).toEqual([
      'pagedmatch.one@t1.example',
      'pagedmatch.two@t2.example',
      'pagedmatch.three@t3.example',
      'pagedmatch.four@t4.example',
      'pagedmatch.global@global.example',
    ])

    // Explicit organizationId filter narrows cross-tenant search to matching org beyond keyset page 1
    const org3Res = await GET(makeRequest(`/api/auth/users?search=pagedmatch&organizationId=${ORG_3}&page=1&pageSize=10`))
    expect(org3Res.status).toBe(200)
    const org3Body = await org3Res.json()
    expect(org3Body.total).toBe(1)
    expect(org3Body.items.map((item: { id: string }) => item.id)).toEqual([USER_T3_ID])

    // Superadmin `?name=` filter also matches encrypted-domain `name` tokens across all 4 tenants + null tenant
    const nameRes = await GET(makeRequest('/api/auth/users?name=PagedMatch&page=1&pageSize=10'))
    expect(nameRes.status).toBe(200)
    const nameBody = await nameRes.json()
    expect(nameBody.total).toBe(5)
    expect(nameBody.items.map((item: { id: string }) => item.id)).toEqual(ALL_MATCHING_IDS)
  })

  it('enforces strict tenant isolation for non-superadmin callers', async () => {
    currentAuth = {
      sub: TENANT2_ADMIN_ACTOR_ID,
      tenantId: TENANT_2,
      orgId: ORG_2,
      isSuperAdmin: false,
      roles: ['admin'],
    }

    const response = await GET(makeRequest('/api/auth/users?search=pagedmatch&page=1&pageSize=10'))
    expect(response.status).toBe(200)
    const body = await response.json()

    expect(body.isSuperAdmin).toBe(false)
    expect(body.total).toBe(1)
    expect(body.totalPages).toBe(1)
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      id: USER_T2_ID,
      email: 'pagedmatch.two@t2.example',
      tenantId: TENANT_2,
      organizationId: ORG_2,
    })
  })
})
