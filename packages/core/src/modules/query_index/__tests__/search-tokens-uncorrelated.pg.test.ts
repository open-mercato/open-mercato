/** @jest-environment node */
/**
 * Real-Postgres regression suite for #11862: verifies that both HybridQueryEngine
 * and BasicQueryEngine execute tokenized `$ilike` filters as uncorrelated `IN`
 * subqueries (no correlated Postgres `SubPlan` per outer row) and preserve exact
 * row/count results, per-field all-words semantics, tenant/org scoping, null
 * tenant scoping, and `LEFT JOIN` nullable `entity_id` handling.
 */
import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { MikroORM, type PostgreSqlDriver } from '@mikro-orm/postgresql'
import { CompiledQuery, sql } from 'kysely'
import { Pool } from 'pg'
import type { StartedTestContainer } from 'testcontainers'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { clearSearchTokenPresenceCache } from '@open-mercato/shared/lib/search/availability'
import { invalidateAllSearchTokenSchemaCaches } from '@open-mercato/shared/lib/search/storageMode'
import { prepareCompactSearchTokenReadContext } from '@open-mercato/shared/lib/search/tokenLookup'
import { tokenizeQuery, tokenizeStrictQuery, tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { CustomFieldDef, CustomFieldValue, EncryptionMap } from '@open-mercato/core/modules/entities/data/entities'
import { CustomerEntity, CustomerPersonProfile } from '@open-mercato/core/modules/customers/data/entities'
import * as queryIndexEntities from '../data/entities'
import { EntityIndexRow } from '../data/entities'
import { replaceSearchTokensForRecord } from '../lib/search-tokens'
import { HybridQueryEngine } from '../lib/engine'

const PG_URL = process.env.OM_QUERY_INDEX_PG_URL ?? process.env.OM_SEARCH_TOKENS_PG_URL
const describeWithPostgres = PG_URL || process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const CUSTOMER_ENTITY = 'customers:customer_entity'
const PERSON_PROFILE = 'customers:customer_person_profile'

type ExplainNode = {
  'Node Type'?: string
  'Parent Relationship'?: string
  'Subplan Name'?: string
  Plans?: ExplainNode[]
}

function collectPlanNodes(node: ExplainNode, acc: ExplainNode[] = []): ExplainNode[] {
  acc.push(node)
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) collectPlanNodes(child, acc)
  }
  return acc
}

describeWithPostgres('search_tokens uncorrelated IN execution on Postgres (#11862)', () => {
  const originalEnv = { ...process.env }
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver>
  let schemaName: string | undefined

  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const orgA = randomUUID()
  const orgB = randomUUID()
  const orgC = randomUUID()

  const idMatch = randomUUID()
  const idOneWord = randomUUID()
  const idSplitFields = randomUUID()
  const idOtherOrg = randomUUID()
  const idOtherTenant = randomUUID()
  const idNoIndexRow = randomUUID()
  const idNullTenant = randomUUID()
  const profileMatchId = randomUUID()

  async function seedTokens(
    db: ReturnType<MikroORM<PostgreSqlDriver>['em']['getKysely']>,
    entityType: string,
    entityId: string,
    doc: Record<string, unknown>,
    tenantId: string | null,
    organizationId: string | null,
  ) {
    await replaceSearchTokensForRecord(db as any, {
      entityType,
      recordId: entityId,
      tenantId,
      organizationId,
      doc,
      guardCiphertext: false,
      encryptedFields: new Set(Object.keys(doc)),
    })
  }

  beforeAll(async () => {
    process.env.OM_SEARCH_TOKEN_INSTANCE_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    process.env.TENANT_DATA_ENCRYPTION_KEY = 'test-uncorrelated-encryption-secret'
    invalidateAllSearchTokenSchemaCaches()

    const entityClasses = Object.values(queryIndexEntities).filter(
      (entry) => typeof entry === 'function' && entry.name !== 'SearchToken',
    )

    if (PG_URL) {
      schemaName = `uncorr_${randomUUID().replaceAll('-', '')}`
      const admin = new Pool({ connectionString: PG_URL })
      await admin.query(`create schema "${schemaName}"`)
      await admin.end()
      orm = await MikroORM.init({
        entities: [
          CustomerEntity,
          CustomerPersonProfile,
          ...entityClasses,
          CustomFieldDef,
          CustomFieldValue,
          EncryptionMap,
        ],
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
          POSTGRES_DB: 'query_index_test',
          POSTGRES_USER: 'query_index_test',
          POSTGRES_PASSWORD: 'query_index_test',
        })
        .withExposedPorts(5432)
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start()

      orm = await MikroORM.init({
        entities: [
          CustomerEntity,
          CustomerPersonProfile,
          ...entityClasses,
          CustomFieldDef,
          CustomFieldValue,
          EncryptionMap,
        ],
        host: postgres.getHost(),
        port: postgres.getMappedPort(5432),
        dbName: 'query_index_test',
        user: 'query_index_test',
        password: 'query_index_test',
      })
    }
    await orm.schema.create()

    // Create compact search_tokens table (non-ORM raw DDL table under Phase 2)
    const ddlDb = orm.em.getKysely<any>()
    await sql`
      create table if not exists search_tokens (
        token_hash bigint not null,
        created_at timestamptz(6) not null default now(),
        tenant_id uuid,
        organization_id uuid,
        entity_id uuid not null,
        entity_type smallint not null,
        field smallint not null,
        key_version smallint not null default 0
      )
    `.execute(ddlDb)
    await sql`
      create index if not exists search_tokens_covering_lookup_idx
        on search_tokens (tenant_id, token_hash, entity_type, field, organization_id)
        include (entity_id)
    `.execute(ddlDb)
    await sql`
      create index if not exists search_tokens_entity_idx
        on search_tokens (entity_type, entity_id)
    `.execute(ddlDb)
    await sql`
      create index if not exists search_tokens_presence_idx
        on search_tokens (entity_type, tenant_id, organization_id)
    `.execute(ddlDb)

    const em = orm.em.fork()
    // Mark primary_email as encrypted for tenantA so plaintext narrowing stays off and
    // raw ILIKE cannot match the synthetic ciphertext envelope.
    em.create(EncryptionMap, {
      entityId: CUSTOMER_ENTITY,
      tenantId: tenantA,
      organizationId: orgA,
      fieldsJson: [{ field: 'primary_email' }, { field: 'display_name' }],
      isActive: true,
    })
    em.create(CustomFieldDef, {
      entityId: CUSTOMER_ENTITY,
      key: 'notes',
      kind: 'text',
      tenantId: tenantA,
      organizationId: orgA,
      isActive: true,
    })

    const cipher = (tag: string) => `AAAAAAAAAAAAAAAA:${tag}:BBBBBBBBBBBBBBBBBBBBBBBB:v1`

    const makeCustomer = (id: string, tenantId: string, organizationId: string, tag: string) =>
      em.create(CustomerEntity, {
        id,
        kind: 'person',
        displayName: cipher(`name-${tag}`),
        primaryEmail: cipher(`email-${tag}`),
        tenantId,
        organizationId,
        isActive: true,
      })

    const matchEntity = makeCustomer(idMatch, tenantA, orgA, 'match')
    makeCustomer(idOneWord, tenantA, orgA, 'one-word')
    makeCustomer(idSplitFields, tenantA, orgA, 'split')
    makeCustomer(idOtherOrg, tenantA, orgB, 'other-org')
    makeCustomer(idOtherTenant, tenantB, orgC, 'other-tenant')
    makeCustomer(idNoIndexRow, tenantA, orgA, 'no-index')

    em.create(CustomerPersonProfile, {
      id: profileMatchId,
      entity: matchEntity,
      tenantId: tenantA,
      organizationId: orgA,
      firstName: 'Elar',
      lastName: 'Dell',
      jobTitle: cipher('title-match'),
    })

    em.create(CustomFieldValue, {
      entityId: CUSTOMER_ENTITY,
      recordId: idMatch,
      fieldKey: 'notes',
      valueText: 'quantum ledger note',
      tenantId: tenantA,
      organizationId: orgA,
    })

    // Seed entity_indexes for every tenantA record EXCEPT idNoIndexRow so LEFT JOIN produces NULL ei.entity_id.
    const makeIndexRow = (entityId: string, tenantId: string, organizationId: string, doc: Record<string, unknown>) =>
      em.create(EntityIndexRow, {
        entityType: CUSTOMER_ENTITY,
        entityId,
        tenantId,
        organizationId,
        doc,
      })

    makeIndexRow(idMatch, tenantA, orgA, { id: idMatch, 'cf:notes': 'quantum ledger note' })
    makeIndexRow(idOneWord, tenantA, orgA, { id: idOneWord, 'cf:notes': 'unrelated note' })
    makeIndexRow(idSplitFields, tenantA, orgA, { id: idSplitFields })
    makeIndexRow(idOtherOrg, tenantA, orgB, { id: idOtherOrg, 'cf:notes': 'quantum ledger note' })
    makeIndexRow(idOtherTenant, tenantB, orgC, { id: idOtherTenant, 'cf:notes': 'quantum ledger note' })
    em.create(EntityIndexRow, {
      entityType: CUSTOMER_ENTITY,
      entityId: idNullTenant,
      tenantId: null,
      organizationId: null,
      doc: { id: idNullTenant },
    })

    await em.flush()

    // Seed compact search_tokens
    await seedTokens(ddlDb, CUSTOMER_ENTITY, idMatch, {
      primary_email: 'elar.dell@example.com',
      display_name: 'Elar Vance',
      'cf:notes': 'quantum ledger note',
    }, tenantA, orgA)
    await seedTokens(ddlDb, PERSON_PROFILE, profileMatchId, {
      job_title: 'Principal Architect',
    }, tenantA, orgA)

    await seedTokens(ddlDb, CUSTOMER_ENTITY, idOneWord, {
      primary_email: 'elar@example.com',
    }, tenantA, orgA)
    await seedTokens(ddlDb, CUSTOMER_ENTITY, idSplitFields, {
      primary_email: 'elar@example.com',
      display_name: 'Dell Carter',
    }, tenantA, orgA)

    await seedTokens(ddlDb, CUSTOMER_ENTITY, idOtherOrg, {
      primary_email: 'elar.dell@example.com',
    }, tenantA, orgB)
    await seedTokens(ddlDb, CUSTOMER_ENTITY, idOtherTenant, {
      primary_email: 'elar.dell@example.com',
    }, tenantB, orgC)
    await seedTokens(ddlDb, CUSTOMER_ENTITY, idNoIndexRow, {
      primary_email: 'elar.dell@example.com',
    }, tenantA, orgA)
    await seedTokens(ddlDb, CUSTOMER_ENTITY, idNullTenant, {
      primary_email: 'elar.dell@example.com',
    }, null, null)

    clearSearchTokenPresenceCache()
  }, 120_000)

  afterAll(async () => {
    process.env = { ...originalEnv }
    invalidateAllSearchTokenSchemaCaches()
    try {
      if (schemaName && orm) {
        await sql.raw(`drop schema if exists "${schemaName}" cascade`).execute(orm.em.getKysely<any>())
      }
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  function makeEngines() {
    const em = orm.em.fork()
    const basic = new BasicQueryEngine(em, () => em.getKysely())
    const fallbackSpy = {
      query: jest.fn(async () => {
        throw new Error('HybridQueryEngine unexpectedly fell back to BasicQueryEngine')
      }),
    }
    const hybrid = new HybridQueryEngine(em, fallbackSpy as unknown as BasicQueryEngine)
    return { em, basic, hybrid, fallbackSpy }
  }

  test('HybridQueryEngine and BasicQueryEngine return identical rows and counts for emailContains, OR-group, cf:*, and join filters', async () => {
    const prevForcePartial = process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES
    process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES = 'true'
    try {
      const { basic, hybrid, fallbackSpy } = makeEngines()

      // 1. Base two-word emailContains filter (matches idMatch + idNoIndexRow in tenantA/orgA; excludes single-word, split-field, other-org, other-tenant)
      const emailOpts = {
        tenantId: tenantA,
        organizationIds: [orgA],
        fields: ['id'],
        filters: { primary_email: { $ilike: '%elar dell%' } },
        page: { page: 1, pageSize: 20 },
      }
      const [hybridEmail, basicEmail] = await Promise.all([
        hybrid.query(CUSTOMER_ENTITY, emailOpts),
        basic.query(CUSTOMER_ENTITY, emailOpts),
      ])
      const expectedEmailIds = [idMatch, idNoIndexRow].sort()
      expect(hybridEmail.items.map((r: any) => r.id).sort()).toEqual(expectedEmailIds)
      expect(hybridEmail.total).toBe(2)
      expect(basicEmail.items.map((r: any) => r.id).sort()).toEqual(expectedEmailIds)
      expect(basicEmail.total).toBe(2)

      // 2. OR-group across display_name and primary_email
      const orOpts = {
        tenantId: tenantA,
        organizationIds: [orgA],
        fields: ['id'],
        filters: {
          $or: [
            { display_name: { $ilike: '%dell carter%' } },
            { primary_email: { $ilike: '%elar dell%' } },
          ],
        },
        page: { page: 1, pageSize: 20 },
      }
      const hybridOr = await hybrid.query(CUSTOMER_ENTITY, orOpts)
      expect(hybridOr.items.map((r: any) => r.id).sort()).toEqual([idMatch, idNoIndexRow, idSplitFields].sort())
      expect(hybridOr.total).toBe(3)

      // 3. Custom-field $ilike filter (idNoIndexRow has NULL LEFT JOIN ei.entity_id and must be cleanly excluded by HybridQueryEngine itself)
      const cfOpts = {
        tenantId: tenantA,
        organizationIds: [orgA],
        fields: ['id', 'cf:notes'],
        filters: { 'cf:notes': { $ilike: '%quantum ledger%' } },
        page: { page: 1, pageSize: 20 },
      }
      const [hybridCf, basicCf] = await Promise.all([
        hybrid.query(CUSTOMER_ENTITY, cfOpts),
        basic.query(CUSTOMER_ENTITY, cfOpts),
      ])
      expect(hybridCf.items.map((r: any) => r.id)).toEqual([idMatch])
      expect(hybridCf.total).toBe(1)
      expect(basicCf.items.map((r: any) => r.id)).toEqual([idMatch])
      expect(basicCf.total).toBe(1)

      // 4. Join $ilike filter on customer_people.job_title (verified on BOTH HybridQueryEngine and BasicQueryEngine)
      const joinOpts = {
        tenantId: tenantA,
        organizationIds: [orgA],
        fields: ['id'],
        customFieldSources: [
          {
            entityId: PERSON_PROFILE,
            table: 'customer_people',
            alias: 'person_profile',
            join: { fromField: 'id', toField: 'entity_id' },
          },
        ],
        filters: { 'person_profile.job_title': { $ilike: '%principal architect%' } },
        page: { page: 1, pageSize: 20 },
      }
      const [hybridJoin, basicJoin] = await Promise.all([
        hybrid.query(CUSTOMER_ENTITY, joinOpts),
        basic.query(CUSTOMER_ENTITY, joinOpts),
      ])
      expect(hybridJoin.items.map((r: any) => r.id)).toEqual([idMatch])
      expect(hybridJoin.total).toBe(1)
      expect(basicJoin.items.map((r: any) => r.id)).toEqual([idMatch])
      expect(basicJoin.total).toBe(1)

      expect(fallbackSpy.query).not.toHaveBeenCalled()
    } finally {
      if (prevForcePartial === undefined) delete process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES
      else process.env.FORCE_QUERY_INDEX_ON_PARTIAL_INDEXES = prevForcePartial
    }
  })

  test('null tenantId scoping isolates null-tenant tokens using IS NULL', async () => {
    const { em, hybrid, basic } = makeEngines()
    const db = em.getKysely<any>()
    const { tokens } = tokenizeQuery('elar dell', resolveSearchConfig())
    const compactContext = await prepareCompactSearchTokenReadContext({
      db,
      entityTypes: [CUSTOMER_ENTITY],
      fields: ['primary_email'],
      tenantId: null,
    })

    const probeHybrid = db
      .selectFrom('entity_indexes as b')
      .select('b.entity_id as id')
      .where('b.entity_type', '=', CUSTOMER_ENTITY)
    const hybridResult = (hybrid as any).applySearchTokens(probeHybrid, {
      entity: CUSTOMER_ENTITY,
      field: 'primary_email',
      hashes: [],
      tokens,
      compactContext,
      recordIdIsUuid: false,
      recordIdColumn: 'b.entity_id',
      tenantId: null,
      organizationScope: null,
      mintAlias: () => 'st_0',
    })
    const hybridRows = await hybridResult.builder.execute()
    expect(hybridRows.map((r: any) => r.id)).toEqual([idNullTenant])

    const probeBasic = db
      .selectFrom('entity_indexes as b')
      .select('b.entity_id as id')
      .where('b.entity_type', '=', CUSTOMER_ENTITY)
    const basicResult = (basic as any).applySearchTokens(probeBasic, {
      entity: CUSTOMER_ENTITY,
      field: 'primary_email',
      hashes: [],
      tokens,
      compactContext,
      recordIdIsUuid: false,
      recordIdColumn: 'b.entity_id',
      tenantId: null,
      organizationScope: null,
    })
    const basicRows = await basicResult.builder.execute()
    expect(basicRows.map((r: any) => r.id)).toEqual([idNullTenant])
  })

  test('EXPLAIN (FORMAT JSON) shows no correlated SubPlan for both HybridQueryEngine and BasicQueryEngine', async () => {
    const { em, basic, hybrid } = makeEngines()
    const db = em.getKysely<any>()
    const { tokens } = tokenizeQuery('elar dell', resolveSearchConfig())
    const compactContext = await prepareCompactSearchTokenReadContext({
      db,
      entityTypes: [CUSTOMER_ENTITY],
      fields: ['primary_email'],
      tenantId: tenantA,
    })

    const hybridQuery = (hybrid as any)
      .applySearchTokens(
        db.selectFrom('customer_entities as b').select('b.id').where('b.tenant_id', '=', tenantA),
        {
          entity: CUSTOMER_ENTITY,
          field: 'primary_email',
          hashes: [],
          tokens,
          compactContext,
          recordIdIsUuid: true,
          recordIdColumn: 'b.id',
          tenantId: tenantA,
          organizationScope: { ids: [orgA], includeNull: false },
          mintAlias: () => 'st_0',
        },
      )
      .builder.compile()

    const basicQuery = (basic as any)
      .applySearchTokens(
        db.selectFrom('customer_entities').select('customer_entities.id').where('customer_entities.tenant_id', '=', tenantA),
        {
          entity: CUSTOMER_ENTITY,
          field: 'primary_email',
          hashes: [],
          tokens,
          compactContext,
          recordIdIsUuid: true,
          recordIdColumn: 'customer_entities.id',
          tenantId: tenantA,
          organizationScope: { ids: [orgA], includeNull: false },
        },
      )
      .builder.compile()

    for (const compiled of [hybridQuery, basicQuery]) {
      const explainResult = await db.executeQuery<{
        'QUERY PLAN': Array<{ Plan: ExplainNode }>
      }>(CompiledQuery.raw(`EXPLAIN (FORMAT JSON) ${compiled.sql}`, [...compiled.parameters]))
      const rootPlan = explainResult.rows[0]?.['QUERY PLAN']?.[0]?.Plan
      expect(rootPlan).toBeDefined()
      const nodes = collectPlanNodes(rootPlan!)
      const correlatedSubplans = nodes.filter(
        (n) => n['Parent Relationship'] === 'SubPlan' || (typeof n['Subplan Name'] === 'string' && n['Subplan Name'].startsWith('SubPlan')),
      )
      expect(correlatedSubplans).toEqual([])
    }
  })

  test('tokenizeStrictQuery and tokenizeText return identical results on Postgres for prefix-closed search_tokens', async () => {
    const { em, basic, hybrid } = makeEngines()
    const db = em.getKysely<any>()
    const compactContext = await prepareCompactSearchTokenReadContext({
      db,
      entityTypes: [CUSTOMER_ENTITY],
      fields: ['primary_email', 'display_name'],
      tenantId: tenantA,
    })
    const queries = [
      { field: 'primary_email', term: 'elar' },
      { field: 'primary_email', term: 'ela elar' },
      { field: 'primary_email', term: 'elar.dell@example.com' },
      { field: 'primary_email', term: 'elar dell' },
      { field: 'display_name', term: 'Elar Vance' },
      { field: 'display_name', term: 'del dell' },
    ]
    const configs = [
      { ...resolveSearchConfig(), enablePartials: true },
      { ...resolveSearchConfig(), enablePartials: false },
    ]

    for (const cfg of configs) {
      for (const { field, term } of queries) {
        const strictTokens = tokenizeStrictQuery(term, cfg).tokens
        const legacyTokens = tokenizeText(term, cfg).tokens
        expect(strictTokens.length).toBeGreaterThan(0)
        if (cfg.enablePartials) {
          expect(strictTokens.length).toBeLessThanOrEqual(legacyTokens.length)
        }

        const runHybrid = async (tokens: string[]) => {
          const rows = await (hybrid as any)
            .applySearchTokens(
              db.selectFrom('customer_entities as b').select('b.id').where('b.tenant_id', '=', tenantA),
              {
                entity: CUSTOMER_ENTITY,
                field,
                hashes: [],
                tokens,
                compactContext,
                recordIdIsUuid: true,
                recordIdColumn: 'b.id',
                tenantId: tenantA,
                organizationScope: { ids: [orgA], includeNull: false },
                mintAlias: () => 'st_0',
              },
            )
            .builder.execute()
          return rows.map((r: any) => r.id).sort()
        }

        const runBasic = async (tokens: string[]) => {
          const rows = await (basic as any)
            .applySearchTokens(
              db.selectFrom('customer_entities').select('customer_entities.id').where('customer_entities.tenant_id', '=', tenantA),
              {
                entity: CUSTOMER_ENTITY,
                field,
                hashes: [],
                tokens,
                compactContext,
                recordIdIsUuid: true,
                recordIdColumn: 'customer_entities.id',
                tenantId: tenantA,
                organizationScope: { ids: [orgA], includeNull: false },
              },
            )
            .builder.execute()
          return rows.map((r: any) => r.id).sort()
        }

        const [hybridStrict, hybridLegacy, basicStrict, basicLegacy] = await Promise.all([
          runHybrid(strictTokens),
          runHybrid(legacyTokens),
          runBasic(strictTokens),
          runBasic(legacyTokens),
        ])
        expect(hybridStrict).toEqual(hybridLegacy)
        expect(basicStrict).toEqual(basicLegacy)
        expect(hybridStrict).toEqual(basicStrict)
      }
    }
  })
})
