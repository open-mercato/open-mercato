import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import type { SearchConfig } from '../config'
import {
  findEntityIdsBySearchTokens,
  findEntityIdsBySearchTokensAcrossSources,
  type SearchTokenDatabase,
} from '../tokenLookup'
import { tokenizeIndexField, tokenizeText } from '../tokenize'
import { getSearchModuleConfigs, registerSearchModuleConfigs } from '../../../modules/search'
import { clearSearchFieldPolicyCache } from '../fieldPolicy'
import { ensureSearchTokenEntityTypeId, ensureSearchTokenFieldIds } from '../dictionary'
import { invalidateAllSearchTokenSchemaCaches } from '../storageMode'
import {
  clearSearchTokenKeyCache,
  hashSearchToken,
  resolveSearchTokenWriteKey,
  resolveSearchTokenWriteKeySet,
} from '../tokenKey'

/**
 * #11484: the list lookup now sends one full-word hash per query word. This pins, against a real
 * PostgreSQL, that it returns exactly the ids the former prefix-expanded lookup returned.
 */

const databaseUrl = process.env.OM_SEARCH_TOKENS_PG_URL
const describePostgres = databaseUrl ? describe : describe.skip

const ENTITY_TYPE = 'customers:customer_person_profile'
const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

const config: SearchConfig = {
  enabled: true,
  minTokenLength: 3,
  enablePartials: true,
  hashAlgorithm: 'sha256',
  storeRawTokens: false,
  blocklistedFields: [],
}

const records: Array<Record<string, string>> = [
  { display_name: 'Lina Lowe', primary_email: 'lina.lowe@example.com', linked_in_url: 'https://www.linkedin.com/in/lina-lowe' },
  { display_name: 'Lin Smith', primary_email: 'lin@example.com', linked_in_url: 'https://www.linkedin.com/in/lin-smith' },
  { display_name: 'Linus Lindqvist', primary_email: 'linus@example.org', linked_in_url: 'https://www.linkedin.com/in/linus' },
  { display_name: 'Elar Dell', primary_email: 'elar@dell.example', linked_in_url: '' },
  { display_name: 'Elara Dellacroix', primary_email: 'elara@example.com', linked_in_url: '' },
  { display_name: 'Łukasz Żółć', primary_email: 'lukasz@example.pl', linked_in_url: '' },
  { display_name: 'Smithson Examination', primary_email: 'exam@clinic.example', linked_in_url: '' },
]

const queries = [
  'Lina', 'lin', 'Lowe', 'Lin Lowe', 'lina lowe', 'Elar Dell', 'Dell Elar', 'Elar', 'exam', 'example', 'smi',
  'Smith', 'Smithson', 'lukasz', 'Łukasz Zolc', 'linkedin', 'https', 'www linkedin', 'lina lina', 'Lindqvist Linus',
  'nomatch', 'lina example',
]

describePostgres('findEntityIdsBySearchTokens against PostgreSQL (#11484)', () => {
  let pool: Pool
  let db: Kysely<SearchTokenDatabase>
  let schema: string
  const ids: string[] = records.map(() => randomUUID())

  beforeAll(async () => {
    schema = `token_lookup_${randomUUID().replaceAll('-', '')}`
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema "${schema}"`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    db = new Kysely<SearchTokenDatabase>({ dialect: new PostgresDialect({ pool }) })
    await sql`create table search_tokens (
      entity_type text not null, entity_id text not null, field text not null, token_hash text not null,
      tenant_id uuid, organization_id uuid
    )`.execute(db)
    const rows = records.flatMap((record, index) => Object.entries(record).flatMap(([field, value]) =>
      tokenizeText(value, config).hashes.map((tokenHash) => ({
        entity_type: ENTITY_TYPE,
        entity_id: ids[index],
        field,
        token_hash: tokenHash,
        tenant_id: TENANT,
        organization_id: ORG,
      }))))
    await db.insertInto('search_tokens').values(rows).execute()
  })

  afterAll(async () => {
    if (db) {
      await sql.raw(`drop schema "${schema}" cascade`).execute(db)
      await db.destroy()
    }
  })

  async function prefixExpandedIds(query: string, fields?: string[]): Promise<string[]> {
    const { hashes } = tokenizeText(query, config)
    if (!hashes.length) return []
    let builder = db
      .selectFrom('search_tokens')
      .select('entity_id')
      .where('entity_type', '=', ENTITY_TYPE)
      .where('token_hash', 'in', hashes)
      .where('tenant_id', '=', TENANT)
      .where('organization_id', '=', ORG)
    if (fields?.length) builder = builder.where('field', 'in', fields)
    const rows = await builder
      .groupBy('entity_id')
      .having(sql<boolean>`count(distinct token_hash) >= ${hashes.length}`)
      .execute()
    return rows.map((row) => row.entity_id).sort()
  }

  async function fullWordIds(query: string, fields?: string[]): Promise<string[]> {
    const result = await findEntityIdsBySearchTokens({
      db,
      entityType: ENTITY_TYPE,
      query,
      fields,
      scope: { tenantId: TENANT, organizationId: ORG },
      config,
    })
    return result.matched ? [...result.ids].sort() : []
  }

  it.each(queries)('returns the same ids as the prefix-expanded lookup for %p', async (query) => {
    expect(await fullWordIds(query)).toEqual(await prefixExpandedIds(query))
  })

  it.each(queries)('returns the same ids for %p when scoped to name and email', async (query) => {
    const fields = ['display_name', 'primary_email']
    expect(await fullWordIds(query, fields)).toEqual(await prefixExpandedIds(query, fields))
  })

  it('still matches a typed prefix and still narrows on every word', async () => {
    expect(await fullWordIds('smi')).toEqual([ids[1], ids[6]].sort())
    expect(await fullWordIds('Elar Dell')).toEqual([ids[3], ids[4]].sort())
    expect(await fullWordIds('lina lowe')).toEqual([ids[0]])
  })
})

describePostgres('Phase 1 search_tokens lookups against PostgreSQL (#11831)', () => {
  const TENANT_A = '11111111-1111-4111-8111-111111111111'
  const TENANT_B = '22222222-2222-4222-8222-222222222222'
  const ORG_A = '33333333-3333-4333-8333-333333333333'
  const ORG_B = '44444444-4444-4444-8444-444444444444'
  const ORG_C = '55555555-5555-4555-8555-555555555555'

  const CUSTOMER_ENTITY = 'customers:customer_entity'
  const PERSON_PROFILE = 'customers:customer_person_profile'

  const personBothWords = randomUUID()
  const profileBothWords = randomUUID()
  const personOnlyDiscuss = randomUUID()
  const profileOnlyDiscuss = randomUUID()
  const personOtherOrg = randomUUID()
  const profileOtherOrg = randomUUID()
  const personOrgC = randomUUID()
  const personOtherTenant = randomUUID()
  const personNullOrg = randomUUID()
  const personNullTenant = randomUUID()
  const longTextOnlyAnnabelle = randomUUID()
  const longTextAnnaAndAnnabelle = randomUUID()

  let pool: Pool
  let db: Kysely<SearchTokenDatabase>
  let schema: string
  let previousSearchConfigs: ReturnType<typeof getSearchModuleConfigs>

  async function insertTokens(
    entityType: string,
    entityId: string,
    field: string,
    text: string,
    tenantId: string | null,
    organizationId: string | null,
    enablePartials = true,
  ) {
    const { hashes } = tokenizeIndexField(text, config, { enablePartials })
    if (!hashes.length) return
    await db
      .insertInto('search_tokens')
      .values(
        hashes.map((tokenHash) => ({
          entity_type: entityType,
          entity_id: entityId,
          field,
          token_hash: tokenHash,
          tenant_id: tenantId,
          organization_id: organizationId,
        })),
      )
      .execute()
  }

  beforeAll(async () => {
    previousSearchConfigs = getSearchModuleConfigs()
    registerSearchModuleConfigs([])
    clearSearchFieldPolicyCache()

    schema = `token_lookup_p1_${randomUUID().replaceAll('-', '')}`
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema "${schema}"`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    db = new Kysely<SearchTokenDatabase>({ dialect: new PostgresDialect({ pool }) })

    await sql`create table search_tokens (
      entity_type text not null,
      entity_id text not null,
      field text not null,
      token_hash text not null,
      tenant_id uuid,
      organization_id uuid
    )`.execute(db)

    await sql`create table customer_people (
      id uuid primary key,
      entity_id uuid not null,
      tenant_id uuid not null,
      organization_id uuid not null
    )`.execute(db)

    await sql`insert into customer_people (id, entity_id, tenant_id, organization_id) values
      (${profileBothWords}::uuid, ${personBothWords}::uuid, ${TENANT_A}::uuid, ${ORG_A}::uuid),
      (${profileOnlyDiscuss}::uuid, ${personOnlyDiscuss}::uuid, ${TENANT_A}::uuid, ${ORG_A}::uuid),
      (${profileOtherOrg}::uuid, ${personOtherOrg}::uuid, ${TENANT_A}::uuid, ${ORG_B}::uuid)
    `.execute(db)

    // Cross-source phrase: "Discuss" on customer_entity, "pricing" on customer_person_profile
    await insertTokens(CUSTOMER_ENTITY, personBothWords, 'display_name', 'Discuss enterprise plan', TENANT_A, ORG_A)
    await insertTokens(PERSON_PROFILE, profileBothWords, 'job_title', 'VP of pricing strategy', TENANT_A, ORG_A)

    // Partial-only record (has only "Discuss", missing "pricing")
    await insertTokens(CUSTOMER_ENTITY, personOnlyDiscuss, 'display_name', 'Discuss roadmap', TENANT_A, ORG_A)
    await insertTokens(PERSON_PROFILE, profileOnlyDiscuss, 'job_title', 'Engineering Lead', TENANT_A, ORG_A)

    // Different orgs / tenants / nulls for 5-state org & tenant scope tests
    await insertTokens(CUSTOMER_ENTITY, personOtherOrg, 'display_name', 'Discuss enterprise plan', TENANT_A, ORG_B)
    await insertTokens(PERSON_PROFILE, profileOtherOrg, 'job_title', 'pricing lead', TENANT_A, ORG_B)
    await insertTokens(CUSTOMER_ENTITY, personOrgC, 'display_name', 'Discuss pricing directly', TENANT_A, ORG_C)
    await insertTokens(CUSTOMER_ENTITY, personOtherTenant, 'display_name', 'Discuss pricing directly', TENANT_B, ORG_A)
    await insertTokens(CUSTOMER_ENTITY, personNullOrg, 'display_name', 'Discuss pricing null org', TENANT_A, null)
    await insertTokens(CUSTOMER_ENTITY, personNullTenant, 'display_name', 'Discuss pricing global', null, null)

    // Whole-word-only long-text records for non-prefix-pruning test ("anna annabelle")
    await insertTokens(CUSTOMER_ENTITY, longTextOnlyAnnabelle, 'description', 'Annabelle reviewed the contract', TENANT_A, ORG_A, false)
    await insertTokens(CUSTOMER_ENTITY, longTextAnnaAndAnnabelle, 'description', 'Anna and Annabelle reviewed the contract', TENANT_A, ORG_A, false)
  })

  afterAll(async () => {
    registerSearchModuleConfigs(previousSearchConfigs)
    clearSearchFieldPolicyCache()
    if (db) {
      await sql.raw(`drop schema "${schema}" cascade`).execute(db)
      await db.destroy()
    }
  })

  const personSources = [
    { entityType: CUSTOMER_ENTITY, fields: ['display_name'] },
    {
      entityType: PERSON_PROFILE,
      fields: ['job_title'],
      mapToEntityIds: { table: 'customer_people', targetColumn: 'entity_id' },
    },
  ]

  it('matches cross-source multi-word phrase "Discuss pricing" via single-SQL UNION ALL without false positives', async () => {
    const result = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: personSources,
      query: 'Discuss pricing',
      scope: { tenantId: TENANT_A, organizationId: ORG_A },
      config,
    })

    expect(result).toEqual({ matched: true, ids: [personBothWords] })
  })

  it('enforces all 5 organizationId/organizationIds states and strict tenant isolation on PostgreSQL', async () => {
    // 1. Explicitly empty organizationIds => fail-closed empty set
    const emptyOrg = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: personSources,
      query: 'Discuss pricing',
      scope: { tenantId: TENANT_A, organizationIds: [] },
      config,
    })
    expect(emptyOrg).toEqual({ matched: true, ids: [] })

    // 2. Concrete single organizationId
    const singleOrg = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: personSources,
      query: 'Discuss pricing',
      scope: { tenantId: TENANT_A, organizationId: ORG_B },
      config,
    })
    expect(singleOrg).toEqual({ matched: true, ids: [personOtherOrg] })

    // 3. Multi-org list excludes unlisted orgs (ORG_C) and other tenants (TENANT_B)
    const multiOrg = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: personSources,
      query: 'Discuss pricing',
      scope: { tenantId: TENANT_A, organizationIds: [ORG_A, ORG_B] },
      config,
    })
    expect(multiOrg.matched).toBe(true)
    if (multiOrg.matched) {
      expect([...multiOrg.ids].sort()).toEqual([personBothWords, personOtherOrg].sort())
    }

    // 4. Explicit organizationId: null matches ONLY organization_id IS NULL rows
    const nullOrg = await findEntityIdsBySearchTokens({
      db,
      entityType: CUSTOMER_ENTITY,
      query: 'Discuss pricing',
      fields: ['display_name'],
      scope: { tenantId: TENANT_A, organizationId: null },
      config,
    })
    expect(nullOrg).toEqual({ matched: true, ids: [personNullOrg] })

    // 5. Unrestricted all-orgs within tenant (organizationId undefined, organizationIds undefined/null)
    const allOrgs = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: personSources,
      query: 'Discuss pricing',
      scope: { tenantId: TENANT_A, organizationIds: null },
      config,
    })
    expect(allOrgs.matched).toBe(true)
    if (allOrgs.matched) {
      expect([...allOrgs.ids].sort()).toEqual([personBothWords, personOtherOrg, personOrgC, personNullOrg].sort())
    }

    // Strict cross-tenant isolation & tenantId: null (IS NULL)
    const tenantB = await findEntityIdsBySearchTokens({
      db,
      entityType: CUSTOMER_ENTITY,
      query: 'Discuss pricing',
      fields: ['display_name'],
      scope: { tenantId: TENANT_B, organizationId: ORG_A },
      config,
    })
    expect(tenantB).toEqual({ matched: true, ids: [personOtherTenant] })

    const nullTenant = await findEntityIdsBySearchTokens({
      db,
      entityType: CUSTOMER_ENTITY,
      query: 'Discuss pricing',
      fields: ['display_name'],
      scope: { tenantId: null, organizationId: null },
      config,
    })
    expect(nullTenant).toEqual({ matched: true, ids: [personNullTenant] })
  })

  it('uses non-prefix-pruning query tokenization for longTextFields ("anna annabelle")', async () => {
    const result = await findEntityIdsBySearchTokens({
      db,
      entityType: CUSTOMER_ENTITY,
      query: 'anna annabelle',
      fields: ['description'],
      scope: { tenantId: TENANT_A, organizationId: ORG_A },
      config,
    })

    expect(result).toEqual({ matched: true, ids: [longTextAnnaAndAnnabelle] })
  })
})

describePostgres('compact_v2 tokenLookup cross-source, superadmin VALUES+IS NULL, and dual-key reads (#11831)', () => {
  const originalEnv = { ...process.env }
  let pool: Pool
  let db: Kysely<any>
  let schema: string

  const TENANT_A = 'aaaaaaaa-1111-4111-8111-111111111111'
  const TENANT_B = 'bbbbbbbb-2222-4222-8222-222222222222'
  const ORG_A = 'cccccccc-1111-4111-8111-111111111111'
  const USER_A = randomUUID()
  const USER_B = randomUUID()
  const USER_GLOBAL = randomUUID()
  const USER_C_MAPPED = randomUUID()
  const ALIAS_A = randomUUID()
  const ALIAS_C = randomUUID()

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_KEY = 'compact-pg-lookup-test-secret'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    clearSearchTokenKeyCache()
    invalidateAllSearchTokenSchemaCaches()

    schema = `compact_lookup_${randomUUID().replaceAll('-', '')}`
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema "${schema}"`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    db = new Kysely({ dialect: new PostgresDialect({ pool }) })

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
      create table user_aliases (
        id uuid primary key,
        user_id uuid not null,
        tenant_id uuid,
        organization_id uuid,
        deleted_at timestamptz(6)
      )
    `.execute(db)

    const userTypeId = await ensureSearchTokenEntityTypeId(db, 'auth:user')
    const aliasTypeId = await ensureSearchTokenEntityTypeId(db, 'auth:user_alias')
    const fieldIds = await ensureSearchTokenFieldIds(db, ['email', 'name', 'alias'])

    async function seedCompact(
      entityTypeId: number,
      entityId: string,
      tenantId: string | null,
      orgId: string | null,
      field: string,
      text: string,
    ) {
      const key = await resolveSearchTokenWriteKey({ tenantId })
      const { tokens } = tokenizeIndexField(text, config, { enablePartials: true })
      const fieldId = fieldIds.get(field)!
      const rows = tokens.map((tok) => {
        const { hash, keyVersion } = hashSearchToken(tok, key)
        return {
          token_hash: hash,
          tenant_id: tenantId,
          organization_id: orgId,
          entity_id: entityId,
          entity_type: entityTypeId,
          field: fieldId,
          key_version: keyVersion,
        }
      })
      await db.insertInto('search_tokens').values(rows).execute()
    }

    await seedCompact(userTypeId, USER_A, TENANT_A, ORG_A, 'name', 'Əli Alpha')
    await seedCompact(userTypeId, USER_B, TENANT_B, null, 'name', 'Əli Beta')
    await seedCompact(userTypeId, USER_GLOBAL, null, null, 'name', 'Əli Global')
    await db
      .insertInto('user_aliases')
      .values([
        { id: ALIAS_A, user_id: USER_A, tenant_id: TENANT_A, organization_id: ORG_A, deleted_at: null },
        { id: ALIAS_C, user_id: USER_C_MAPPED, tenant_id: TENANT_B, organization_id: null, deleted_at: null },
      ])
      .execute()
    await seedCompact(aliasTypeId, ALIAS_A, TENANT_A, ORG_A, 'alias', 'ShadowTag')
    await seedCompact(aliasTypeId, ALIAS_C, TENANT_B, null, 'alias', 'Əli Mapped')
  })

  afterAll(async () => {
    process.env = { ...originalEnv }
    clearSearchTokenKeyCache()
    invalidateAllSearchTokenSchemaCaches()
    if (db) {
      await sql.raw(`drop schema "${schema}" cascade`).execute(db)
      await db.destroy()
    }
  })

  it('finds superadmin cross-tenant + null-tenant matches via compact VALUES + IS NULL', async () => {
    const allTenants = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'Eli',
      fields: ['name'],
      scope: {},
      config,
    })
    expect(allTenants.matched).toBe(true)
    if (allTenants.matched) {
      expect([...allTenants.ids].sort()).toEqual([USER_A, USER_B, USER_GLOBAL].sort())
    }

    const singleTenant = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'Eli',
      fields: ['name'],
      scope: { tenantId: TENANT_A, organizationIds: [ORG_A] },
      config,
    })
    expect(singleTenant).toEqual({ matched: true, ids: [USER_A] })

    const nullTenant = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'Eli',
      fields: ['name'],
      scope: { tenantId: null },
      config,
    })
    expect(nullTenant).toEqual({ matched: true, ids: [USER_GLOBAL] })

    // Multi-source cross-tenant superadmin lookup (`scope: {}`) must execute the UNION ALL + unnest + mapToEntityIds branch
    const acrossSources = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: [
        { entityType: 'auth:user', fields: ['name'] },
        {
          entityType: 'auth:user_alias',
          fields: ['alias'],
          mapToEntityIds: {
            table: 'user_aliases',
            sourceColumn: 'id',
            targetColumn: 'user_id',
            tenantColumn: 'tenant_id',
            organizationColumn: 'organization_id',
          },
        },
      ],
      query: 'Eli',
      scope: {},
      config,
    })
    expect(acrossSources.matched).toBe(true)
    if (acrossSources.matched) {
      expect([...acrossSources.ids].sort()).toEqual([USER_A, USER_B, USER_GLOBAL, USER_C_MAPPED].sort())
    }

    // Cross-source multi-word match where word 1 is on auth:user and word 2 is on mapped auth:user_alias
    const crossSourceWords = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: [
        { entityType: 'auth:user', fields: ['name'] },
        {
          entityType: 'auth:user_alias',
          fields: ['alias'],
          mapToEntityIds: {
            table: 'user_aliases',
            sourceColumn: 'id',
            targetColumn: 'user_id',
            tenantColumn: 'tenant_id',
            organizationColumn: 'organization_id',
          },
        },
      ],
      query: 'Eli ShadowTag',
      scope: {},
      config,
    })
    expect(crossSourceWords).toEqual({ matched: true, ids: [USER_A] })
  })
})

describePostgres('compact_v2 keyset-paged cross-tenant search against PostgreSQL (#11912/#11916)', () => {
  const originalEnv = { ...process.env }
  let pool: Pool
  let db: Kysely<any>
  let schema: string

  const TENANT_1 = '00000000-0000-4000-8000-000000000001'
  const TENANT_2 = '00000000-0000-4000-8000-000000000002'
  const TENANT_3 = '00000000-0000-4000-8000-000000000003'
  const TENANT_4 = '00000000-0000-4000-8000-000000000004'
  const ORG_1 = '10000000-0000-4000-8000-000000000001'
  const ORG_3 = '10000000-0000-4000-8000-000000000003'
  const ORG_4 = '10000000-0000-4000-8000-000000000004'

  const USER_T1 = randomUUID()
  const USER_T2 = randomUUID()
  const USER_T3 = randomUUID()
  const USER_T4 = randomUUID()
  const USER_NULL = randomUUID()
  const USER_SPLIT_ID = randomUUID()
  const USER_BOTH_IN_T4 = randomUUID()
  const USER_MAPPED_T3 = randomUUID()
  const USER_MAPPED_T4 = randomUUID()
  const USER_MAPPED_NULL = randomUUID()

  const ALIAS_T3 = randomUUID()
  const ALIAS_T4 = randomUUID()
  const ALIAS_NULL = randomUUID()
  const ALIAS_BOTH_T4 = randomUUID()
  const ALIAS_SPLIT_T3 = randomUUID()

  const pagedConfig: SearchConfig = {
    ...config,
    maxCrossTenantScopes: 2,
  }

  beforeAll(async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_KEY = 'compact-pg-keyset-test-secret'
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'
    clearSearchTokenKeyCache()
    invalidateAllSearchTokenSchemaCaches()

    schema = `compact_keyset_${randomUUID().replaceAll('-', '')}`
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema "${schema}"`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    db = new Kysely({ dialect: new PostgresDialect({ pool }) })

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
    await sql`
      create table user_aliases (
        id uuid primary key,
        user_id uuid not null,
        tenant_id uuid,
        organization_id uuid,
        deleted_at timestamptz(6)
      )
    `.execute(db)

    const userTypeId = await ensureSearchTokenEntityTypeId(db, 'auth:user')
    const aliasTypeId = await ensureSearchTokenEntityTypeId(db, 'auth:user_alias')
    const fieldIds = await ensureSearchTokenFieldIds(db, ['name', 'alias'])

    async function seedCompact(
      entityTypeId: number,
      entityId: string,
      tenantId: string | null,
      orgId: string | null,
      field: string,
      text: string,
    ) {
      const key = await resolveSearchTokenWriteKey({ tenantId })
      const { tokens } = tokenizeIndexField(text, pagedConfig, { enablePartials: true })
      const fieldId = fieldIds.get(field)!
      const rows = tokens.map((tok) => {
        const { hash, keyVersion } = hashSearchToken(tok, key)
        return {
          token_hash: hash,
          tenant_id: tenantId,
          organization_id: orgId,
          entity_id: entityId,
          entity_type: entityTypeId,
          field: fieldId,
          key_version: keyVersion,
        }
      })
      await db.insertInto('search_tokens').values(rows).execute()
    }

    // 4 non-null tenants + 1 null-tenant matching "KeysetTarget"
    await seedCompact(userTypeId, USER_T1, TENANT_1, ORG_1, 'name', 'KeysetTarget One')
    await seedCompact(userTypeId, USER_T2, TENANT_2, null, 'name', 'KeysetTarget Two')
    await seedCompact(userTypeId, USER_T3, TENANT_3, ORG_3, 'name', 'KeysetTarget Three')
    await seedCompact(userTypeId, USER_T4, TENANT_4, ORG_4, 'name', 'KeysetTarget Four')
    await seedCompact(userTypeId, USER_NULL, null, null, 'name', 'KeysetTarget Global')

    // Multi-word per-tenant scoping: USER_SPLIT_ID has word 1 in TENANT_1 and word 2 in TENANT_3 (must NOT match)
    await seedCompact(userTypeId, USER_SPLIT_ID, TENANT_1, ORG_1, 'name', 'Phoenix')
    await seedCompact(userTypeId, USER_SPLIT_ID, TENANT_3, ORG_3, 'name', 'Nebula')
    // USER_BOTH_IN_T4 has BOTH words inside TENANT_4 (page 2)
    await seedCompact(userTypeId, USER_BOTH_IN_T4, TENANT_4, ORG_4, 'name', 'Phoenix Nebula')

    // Mapped alias rows beyond page 1 + null tenant for across-sources testing
    await db
      .insertInto('user_aliases')
      .values([
        { id: ALIAS_T3, user_id: USER_MAPPED_T3, tenant_id: TENANT_3, organization_id: ORG_3, deleted_at: null },
        { id: ALIAS_T4, user_id: USER_MAPPED_T4, tenant_id: TENANT_4, organization_id: ORG_4, deleted_at: null },
        { id: ALIAS_NULL, user_id: USER_MAPPED_NULL, tenant_id: null, organization_id: null, deleted_at: null },
        { id: ALIAS_BOTH_T4, user_id: USER_T4, tenant_id: TENANT_4, organization_id: ORG_4, deleted_at: null },
        { id: ALIAS_SPLIT_T3, user_id: USER_SPLIT_ID, tenant_id: TENANT_3, organization_id: ORG_3, deleted_at: null },
      ])
      .execute()
    await seedCompact(aliasTypeId, ALIAS_T3, TENANT_3, ORG_3, 'alias', 'KeysetTarget Alias3')
    await seedCompact(aliasTypeId, ALIAS_T4, TENANT_4, ORG_4, 'alias', 'KeysetTarget Alias4')
    await seedCompact(aliasTypeId, ALIAS_NULL, null, null, 'alias', 'KeysetTarget AliasNull')
    await seedCompact(aliasTypeId, ALIAS_BOTH_T4, TENANT_4, ORG_4, 'alias', 'Starlight')
    await seedCompact(aliasTypeId, ALIAS_SPLIT_T3, TENANT_3, ORG_3, 'alias', 'Starlight')
  })

  afterAll(async () => {
    process.env = { ...originalEnv }
    clearSearchTokenKeyCache()
    invalidateAllSearchTokenSchemaCaches()
    if (db) {
      await sql.raw(`drop schema "${schema}" cascade`).execute(db)
      await db.destroy()
    }
  })

  const crossSources = [
    { entityType: 'auth:user', fields: ['name'] },
    {
      entityType: 'auth:user_alias',
      fields: ['alias'],
      mapToEntityIds: {
        table: 'user_aliases',
        sourceColumn: 'id',
        targetColumn: 'user_id',
        tenantColumn: 'tenant_id',
        organizationColumn: 'organization_id',
      },
    },
  ]

  it('exhausts all keyset pages (maxCrossTenantScopes=2) and null-tenant for single-source and across-sources', async () => {
    const single = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'KeysetTarget',
      fields: ['name'],
      scope: {},
      config: pagedConfig,
    })
    expect(single.matched).toBe(true)
    if (single.matched) {
      expect([...single.ids].sort()).toEqual([USER_T1, USER_T2, USER_T3, USER_T4, USER_NULL].sort())
    }

    const across = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: crossSources,
      query: 'KeysetTarget',
      scope: {},
      config: pagedConfig,
    })
    expect(across.matched).toBe(true)
    if (across.matched) {
      expect([...across.ids].sort()).toEqual([
        USER_T1,
        USER_T2,
        USER_T3,
        USER_T4,
        USER_NULL,
        USER_MAPPED_T3,
        USER_MAPPED_T4,
        USER_MAPPED_NULL,
      ].sort())
    }

    // Organization-constrained cross-tenant lookup filters authorized scopes cleanly
    const orgScoped = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'KeysetTarget',
      fields: ['name'],
      scope: { organizationId: ORG_3 },
      config: pagedConfig,
    })
    expect(orgScoped).toEqual({ matched: true, ids: [USER_T3] })
  })

  it('scopes multi-word matches within each tenant across keyset pages (single-source and across-sources)', async () => {
    const singleMultiWord = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'Phoenix Nebula',
      fields: ['name'],
      scope: {},
      config: pagedConfig,
    })
    expect(singleMultiWord).toEqual({ matched: true, ids: [USER_BOTH_IN_T4] })

    // USER_SPLIT_ID has "Phoenix" in TENANT_1 and "Starlight" on alias in TENANT_3 -> must NOT match
    // USER_T4 has "KeysetTarget" in TENANT_4 and "Starlight" on alias in TENANT_4 -> MUST match
    const acrossSplit = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: crossSources,
      query: 'Phoenix Starlight',
      scope: {},
      config: pagedConfig,
    })
    expect(acrossSplit).toEqual({ matched: true, ids: [] })

    const acrossSameTenant = await findEntityIdsBySearchTokensAcrossSources({
      db,
      sources: crossSources,
      query: 'KeysetTarget Starlight',
      scope: {},
      config: pagedConfig,
    })
    expect(acrossSameTenant).toEqual({ matched: true, ids: [USER_T4] })
  })

  it('fails closed when key resolution fails on a later keyset page', async () => {
    clearSearchTokenKeyCache()
    const failingEncryptionService = {
      isEnabled: () => true,
      getReadDeks: async (tenantId: string) => {
        if (tenantId === TENANT_3) {
          throw new Error('KMS outage on page 2 tenant')
        }
        return [{ tenantId, key: Buffer.alloc(32, Number(tenantId.slice(-1))).toString('base64') }]
      },
    }

    await expect(
      findEntityIdsBySearchTokens({
        db,
        entityType: 'auth:user',
        query: 'KeysetTarget',
        fields: ['name'],
        scope: {},
        config: pagedConfig,
        keyDeps: { encryptionService: failingEncryptionService as never },
      }),
    ).rejects.toThrow()

    await expect(
      findEntityIdsBySearchTokensAcrossSources({
        db,
        sources: crossSources,
        query: 'KeysetTarget',
        scope: {},
        config: pagedConfig,
        keyDeps: { encryptionService: failingEncryptionService as never },
      }),
    ).rejects.toThrow()

    clearSearchTokenKeyCache()
  })

  it('enforces strict single-tenant and explicit null-tenant isolation', async () => {
    const tenant3Only = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'KeysetTarget',
      fields: ['name'],
      scope: { tenantId: TENANT_3 },
      config: pagedConfig,
    })
    expect(tenant3Only).toEqual({ matched: true, ids: [USER_T3] })

    const nullOnly = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'KeysetTarget',
      fields: ['name'],
      scope: { tenantId: null },
      config: pagedConfig,
    })
    expect(nullOnly).toEqual({ matched: true, ids: [USER_NULL] })
  })

  it('#11995: deduplicates 2-domain word_slot hashes so 1 word in both domains never satisfies a 2-word AND query', async () => {
    const entityTypeId = await ensureSearchTokenEntityTypeId(db, 'auth:user')
    const fieldIds = await ensureSearchTokenFieldIds(db, ['name', 'bio'])
    const nameFieldId = fieldIds.get('name')!
    const bioFieldId = fieldIds.get('bio')!
    const keySet = await resolveSearchTokenWriteKeySet({ tenantId: TENANT_1 })

    const dupWordOnlyUser = randomUUID()
    const mixedDomainUser = randomUUID()

    const alphaPlain = hashSearchToken('alpha', keySet.plaintext)
    const alphaEnc = hashSearchToken('alpha', keySet.encrypted)
    const betaEnc = hashSearchToken('beta', keySet.encrypted)
    expect(alphaPlain.hash).not.toBe(alphaEnc.hash)

    // dupWordOnlyUser has 'alpha' in BOTH plaintext (bio) and encrypted (name), but NEVER 'beta'
    // mixedDomainUser has 'alpha' in plaintext (bio) and 'beta' in encrypted (name)
    await db
      .insertInto('search_tokens' as any)
      .values([
        {
          token_hash: alphaPlain.hash,
          tenant_id: TENANT_1,
          organization_id: null,
          entity_id: dupWordOnlyUser,
          entity_type: entityTypeId,
          field: bioFieldId,
          key_version: keySet.keyVersion,
        },
        {
          token_hash: alphaEnc.hash,
          tenant_id: TENANT_1,
          organization_id: null,
          entity_id: dupWordOnlyUser,
          entity_type: entityTypeId,
          field: nameFieldId,
          key_version: keySet.keyVersion,
        },
        {
          token_hash: alphaPlain.hash,
          tenant_id: TENANT_1,
          organization_id: null,
          entity_id: mixedDomainUser,
          entity_type: entityTypeId,
          field: bioFieldId,
          key_version: keySet.keyVersion,
        },
        {
          token_hash: betaEnc.hash,
          tenant_id: TENANT_1,
          organization_id: null,
          entity_id: mixedDomainUser,
          entity_type: entityTypeId,
          field: nameFieldId,
          key_version: keySet.keyVersion,
        },
      ])
      .execute()

    const res = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'alpha beta',
      fields: ['name', 'bio'],
      scope: { tenantId: TENANT_1 },
      config: pagedConfig,
    })
    expect(res).toEqual({ matched: true, ids: [mixedDomainUser] })

    const crossRes = await findEntityIdsBySearchTokens({
      db,
      entityType: 'auth:user',
      query: 'alpha beta',
      fields: ['name', 'bio'],
      scope: {},
      config: pagedConfig,
    })
    expect(crossRes.matched).toBe(true)
    expect(crossRes.ids).toContain(mixedDomainUser)
    expect(crossRes.ids).not.toContain(dupWordOnlyUser)
  })
})
