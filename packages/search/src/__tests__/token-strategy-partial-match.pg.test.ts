import { randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import { hashToken, tokenizeText } from '@open-mercato/shared/lib/search/tokenize'
import { resolveSearchConfig } from '@open-mercato/shared/lib/search/config'
import { preferFullMatches } from '@open-mercato/shared/lib/search/partialMatch'
import { TokenSearchStrategy } from '../strategies/token.strategy'

/**
 * #11484 option C against a real PostgreSQL: the strategy returns the full matches first and the
 * partial ones after them, flagged, from one `ORDER BY count(distinct token_hash) DESC LIMIT` query.
 * The full-or-partial choice is made by the caller after its own filters (`preferFullMatches`).
 */

jest.mock('@open-mercato/core/modules/query_index/lib/search-scope', () => {
  const { sql: rawSql } = jest.requireActual('kysely') as typeof import('kysely')
  return {
    resolveQueryIndexSearchScope: async () => ({ tenantGlobalEntityTypes: ['feature_toggles:feature_toggle'], blockedEntityTypes: [] }),
    buildQueryIndexSearchScopePredicate: () => rawSql<boolean>`true`,
  }
})

const databaseUrl = process.env.OM_SEARCH_TOKENS_PG_URL
const describePostgres = databaseUrl ? describe : describe.skip

const ENTITY_TYPE = 'customers:customer_person_profile'
const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'

describePostgres('TokenSearchStrategy partial-match fallback against PostgreSQL (#11484)', () => {
  const config = resolveSearchConfig()
  let pool: Pool
  let db: Kysely<Record<string, never>>
  let schema: string
  const byName = new Map<string, string>()

  const records: Array<[string, Record<string, string>]> = [
    ['full-1', { display_name: 'Elar Dell', email: 'elar@dell.example' }],
    ['full-2', { display_name: 'Dell Elarson', note: 'elar dell elar' }],
    ['partial-1', { display_name: 'Elar Kowalski' }],
    ['partial-2', { display_name: 'Elar Nowak' }],
    ['partial-3', { display_name: 'Elar Wisniewski' }],
    ['partial-4', { display_name: 'Mike Dell' }],
    ['other', { display_name: 'Nobody Here' }],
  ]

  beforeAll(async () => {
    schema = `token_strategy_${randomUUID().replaceAll('-', '')}`
    const admin = new Pool({ connectionString: databaseUrl })
    await admin.query(`create schema "${schema}"`)
    await admin.end()
    pool = new Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` })
    db = new Kysely<Record<string, never>>({ dialect: new PostgresDialect({ pool }) })
    await sql`create table search_tokens (
      entity_type text not null, entity_id text not null, field text not null, token_hash text not null,
      tenant_id uuid, organization_id uuid
    )`.execute(db)
    await sql`create table entity_indexes (
      entity_type text not null, entity_id text not null, tenant_id uuid, organization_id uuid,
      doc jsonb not null, deleted_at timestamptz
    )`.execute(db)
    const rows = records.flatMap(([name, fields]) => {
      const id = randomUUID()
      byName.set(id, name)
      return Object.entries(fields).flatMap(([field, value]) =>
        tokenizeText(value, config).hashes.map((tokenHash) => ({
          entity_type: ENTITY_TYPE,
          entity_id: id,
          field,
          token_hash: tokenHash,
          tenant_id: TENANT,
          organization_id: ORG,
        })))
    })
    await sql`insert into search_tokens ${sql.raw('(entity_type, entity_id, field, token_hash, tenant_id, organization_id)')}
      select * from json_populate_recordset(null::search_tokens, ${JSON.stringify(rows)}::json)`.execute(db)
  })

  afterAll(async () => {
    if (db) {
      await sql.raw(`drop schema "${schema}" cascade`).execute(db)
      await db.destroy()
    }
  })

  async function search(query: string, limit: number) {
    const results = await new TokenSearchStrategy(db as never).search(query, { tenantId: TENANT, organizationId: ORG, limit })
    return results.map((result) => ({ name: byName.get(result.recordId), partial: result.partialMatch === true, score: result.score }))
  }

  it('puts every full match ahead of the partial ones, even under a limit smaller than the partial set', async () => {
    const page = await search('Elar Dell', 3)

    expect(page).toHaveLength(3)
    expect(page.slice(0, 2).map((row) => row.name).sort()).toEqual(['full-1', 'full-2'])
    expect(page.slice(0, 2).every((row) => !row.partial && row.score === 1)).toBe(true)
    expect(page[2].partial).toBe(true)
    expect(page[2].score).toBe(0.5)
  })

  it('counts a word held in several fields of one record once', async () => {
    const page = await search('Elar Dell', 10)

    expect(page.find((row) => row.name === 'full-2')?.score).toBe(1)
  })

  it('returns only partial matches, flagged, when no record holds every word', async () => {
    const page = await search('Elar Dlel', 10)

    expect(page.map((row) => row.name).sort()).toEqual(['full-1', 'full-2', 'partial-1', 'partial-2', 'partial-3'])
    expect(page.every((row) => row.partial)).toBe(true)
  })

  it('keeps the partial matches when the only full matches are filtered out downstream', async () => {
    const results = await new TokenSearchStrategy(db as never).search('Elar Dell', { tenantId: TENANT, organizationId: ORG, limit: 10 })
    const hidden = new Set(['full-1', 'full-2'])
    const visible = preferFullMatches(results.filter((result) => !hidden.has(byName.get(result.recordId) ?? '')))

    expect(visible.map((result) => byName.get(result.recordId)).sort()).toEqual(['partial-1', 'partial-2', 'partial-3', 'partial-4'])
    expect(visible.every((result) => result.partialMatch === true)).toBe(true)
    expect(preferFullMatches(results).map((result) => byName.get(result.recordId)).sort()).toEqual(['full-1', 'full-2'])
  })

  it('deduplicates single-hash field postings before paging within tenant and catalogue scope', async () => {
    const catalogue = 'feature_toggles:feature_toggle'
    const tokenHash = hashToken('needle', config)
    const postings = [
      { entityType: ENTITY_TYPE, id: 'visible', field: 'name', tenant: TENANT, org: ORG },
      { entityType: ENTITY_TYPE, id: 'visible', field: 'notes', tenant: TENANT, org: ORG },
      { entityType: ENTITY_TYPE, id: 'foreign-tenant', field: 'name', tenant: randomUUID(), org: ORG },
      { entityType: ENTITY_TYPE, id: 'foreign-org', field: 'name', tenant: TENANT, org: randomUUID() },
      { entityType: catalogue, id: 'global', field: 'name', tenant: null, org: null },
      { entityType: catalogue, id: 'global', field: 'notes', tenant: null, org: null },
    ]
    for (const posting of postings) {
      await sql`insert into search_tokens (entity_type, entity_id, field, token_hash, tenant_id, organization_id)
        values (${posting.entityType}, ${posting.id}, ${posting.field}, ${tokenHash}, ${posting.tenant}, ${posting.org})`.execute(db)
    }
    const strategy = new TokenSearchStrategy(db as never)
    const options = { tenantId: TENANT, organizationId: ORG, limit: 1 }

    await expect(strategy.search('Needle', options)).resolves.toEqual([
      { entityId: ENTITY_TYPE, recordId: 'visible', organizationId: ORG, source: 'tokens', score: 1 },
    ])
    await expect(strategy.search('Needle', { ...options, offset: 1 })).resolves.toEqual([
      { entityId: catalogue, recordId: 'global', organizationId: null, source: 'tokens', score: 1 },
    ])
    await expect(strategy.search('Needle', { ...options, offset: 2 })).resolves.toEqual([])

    await sql`insert into entity_indexes (entity_type, entity_id, tenant_id, organization_id, doc) values
      (${ENTITY_TYPE}, 'visible', ${TENANT}, ${ORG}, '{"eligible": false}'::jsonb),
      (${ENTITY_TYPE}, 'visible', ${randomUUID()}, ${ORG}, '{"eligible": true}'::jsonb),
      (${catalogue}, 'global', null, null, '{"eligible": true}'::jsonb)`.execute(db)
    await expect(strategy.search('Needle', {
      ...options,
      indexDocFilter: { anyOf: [[{ op: 'eq', key: 'eligible', value: true }]] },
    })).resolves.toEqual([
      { entityId: catalogue, recordId: 'global', organizationId: null, source: 'tokens', score: 1 },
    ])
  })

  it('restricts matching and partialMatch calculation to options.fields (#13949)', async () => {
    const strategy = new TokenSearchStrategy(db as never)
    const allowedOnly = await strategy.search('Elar example', {
      tenantId: TENANT,
      organizationId: ORG,
      limit: 10,
      fields: ['display_name'],
    })
    const bogusSecondWord = await strategy.search('Elar nonexistenttoken', {
      tenantId: TENANT,
      organizationId: ORG,
      limit: 10,
      fields: ['display_name'],
    })

    expect(allowedOnly).toEqual(bogusSecondWord)
    expect(allowedOnly.length).toBeGreaterThan(0)
    expect(allowedOnly.every((row) => row.partialMatch === true)).toBe(true)

    const unrestricted = await strategy.search('Elar example', {
      tenantId: TENANT,
      organizationId: ORG,
      limit: 10,
    })
    expect(unrestricted.some((row) => byName.get(row.recordId) === 'full-1' && row.partialMatch !== true)).toBe(true)
  })
})
